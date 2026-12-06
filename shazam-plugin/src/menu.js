import { HISTORY_KEY, HISTORY_WINDOW_ID, MAX_HISTORY } from './config.js';
import { runtime } from './state.js';
import { slog, withTimeout } from './logger.js';
import { menuSettings, readSettings } from './settings.js';
import {
  groupKeyOf,
  cachedAuthor,
  historyGroups,
  loadAuthorCache,
  normalizeTags,
  readHistoryEntries,
  rememberAuthor,
} from './history-store.js';
import { authorFromPostUrl, isTikTokUrl, postIdOf } from './post-url.js';
import { changeShortcut, exportCsv } from './actions.js';

let offHistoryWindowMessage = null;
let authorBackfillRunning = false;

const historyArtCache = new Map();
const historyArtPending = new Map();

async function lookupAuthorByPost(rawUrl) {
  const url = String(rawUrl || '');
  const postId = postIdOf(url);
  if (!postId || !isTikTokUrl(url)) return '';
  const cache = await loadAuthorCache();
  if (cache[postId]) return cache[postId];
  try {
    const response = await withTimeout(
      octo.session.fetch(
        `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`,
        {
          method: 'GET',
          responseType: 'json',
          timeoutMs: 8_000,
        },
      ),
      10_000,
      null,
      'oembedAuthor',
    );
    if (!response || !response.ok) {
      slog('author:oembed-failed', `status=${response && response.status}`);
      return '';
    }
    let data = response.json;
    if (!data || typeof data !== 'object') {
      try {
        data = JSON.parse(String(response.text || '{}'));
      } catch {
        data = null;
      }
    }
    const author =
      authorFromPostUrl(data && data.author_url) ||
      String((data && data.author_name) || '')
        .replace(/^@/, '')
        .trim()
        .slice(0, 60);
    if (author) await rememberAuthor(postId, author);
    return author;
  } catch (error) {
    slog('author:oembed-error', String((error && error.message) || error));
    return '';
  }
}

async function backfillHistoryAuthors() {
  if (authorBackfillRunning) return;
  authorBackfillRunning = true;
  try {
    await loadAuthorCache();
    const stored = await withTimeout(octo.storage.get(HISTORY_KEY), 5000, null).catch(() => null);
    const entries = readHistoryEntries(stored);
    let changed = false;
    let requests = 0;
    for (const item of entries) {
      if (item.author) continue;
      const fromUrl = authorFromPostUrl(item.url);
      if (fromUrl) {
        item.author = fromUrl;
        changed = true;
        continue;
      }
      const postId = postIdOf(item.url);
      const cached = cachedAuthor(postId);
      if (cached) {
        item.author = cached;
        changed = true;
        continue;
      }
      if (requests >= 3) continue;
      requests += 1;
      const author = await lookupAuthorByPost(item.url);
      if (author) {
        item.author = author;
        changed = true;
      }
    }
    if (changed) {
      await withTimeout(octo.storage.set(HISTORY_KEY, entries.slice(0, MAX_HISTORY)), 5000, null).catch(
        () => {},
      );
      await sendHistoryState();
    }
  } catch (error) {
    slog('author:backfill-error', String((error && error.message) || error));
  } finally {
    authorBackfillRunning = false;
  }
}

export async function saveMenuSettings(raw) {
  const values = raw && typeof raw === 'object' ? raw : {};
  const updates = {};
  if (['auto', '5', '10', '20'].includes(String(values.record_seconds))) {
    updates.record_seconds = String(values.record_seconds);
  }
  if (typeof values.language === 'string') {
    updates.language = values.language.trim().slice(0, 8);
  }
  for (const key of ['auto_copy', 'prefer_metadata', 'history_allow_delete', 'history_hide_failed']) {
    if (typeof values[key] === 'boolean') updates[key] = values[key];
  }
  try {
    for (const [key, value] of Object.entries(updates)) {
      await octo.settings.set(key, value);
    }
    readSettings();
    await sendHistoryState();
    await octo.notify('Настройки сохранены');
  } catch (error) {
    await octo.notify(`Не удалось сохранить настройки: ${error.message}`);
  }
}

export function historyPayload(raw) {
  const entries = readHistoryEntries(raw);
  const visibleEntries = runtime.historyHideFailed ? entries.filter((item) => !item.failed) : entries;
  const groups = historyGroups(visibleEntries).map((group) => ({
    key: group.key,
    line: group.line,
    author: group.author,
    authors: group.authors,
    tags: group.tags,
    note: group.note,
    favorite: group.favorite,
    failed: group.failed,
    reason: group.reason || '',
    artUrl: group.artUrl,
    shazamUrl: group.shazamUrl,
    lastAt: group.lastAt,
    count: group.count,
    occurrences: group.occurrences.map((item) => ({
      id: item.id,
      at: item.at,
      author: item.author,
      postId: item.postId,
      url: item.url,
      postKind: item.postKind,
      isLive: item.isLive,
      source: item.source,
      artUrl: item.art,
      failed: item.failed,
      reason: item.reason || '',
      favorite: item.favorite,
      tags: item.tags,
      note: item.note,
    })),
  }));
  return {
    type: 'history',
    allowDelete: runtime.historyAllowDelete,
    total: visibleEntries.length,
    settings: menuSettings(),
    groups,
  };
}

export async function updateHistoryGroup(key, transform) {
  const normalized = String(key || '');
  if (!normalized) return 0;
  const raw = await withTimeout(octo.storage.get(HISTORY_KEY), 5000, null).catch(() => null);
  const entries = readHistoryEntries(raw);
  let changed = 0;
  const next = entries.map((item) => {
    if (groupKeyOf(item.line) !== normalized) return item;
    changed += 1;
    return { ...item, ...transform(item) };
  });
  if (changed) {
    await withTimeout(octo.storage.set(HISTORY_KEY, next.slice(0, MAX_HISTORY)), 5000, null).catch(
      () => {},
    );
    await sendHistoryState();
  }
  return changed;
}

export async function sendHistoryState() {
  await loadAuthorCache();
  const raw = await withTimeout(octo.storage.get(HISTORY_KEY), 5000, null).catch(() => null);
  await octo.ui.window
    .postMessage(HISTORY_WINDOW_ID, historyPayload(raw))
    .catch(() => null);
}

export async function sendHistoryArt(key, url) {
  const safeKey = String(key || '').slice(0, 240);
  const safeUrl = String(url || '');
  if (!safeKey || !/^https:\/\//i.test(safeUrl)) return;
  const cached = historyArtCache.get(safeUrl);
  if (cached) {
    await octo.ui.window
      .postMessage(HISTORY_WINDOW_ID, { type: 'art', key: safeKey, url: safeUrl, data: cached })
      .catch(() => null);
    return;
  }
  if (historyArtPending.has(safeUrl)) return;
  historyArtPending.set(safeUrl, true);
  try {
    const response = await withTimeout(
      octo.net.fetch(safeUrl, {
        method: 'GET',
        responseType: 'base64',
        timeoutMs: 12_000,
      }),
      15_000,
      null,
      'historyArt',
    );
    if (!response || !response.ok || !response.base64) {
      slog('historyArt:failed', `status=${response && response.status}`);
      return;
    }
    if (String(response.base64).length > 360_000) {
      slog('historyArt:large', String(response.base64).length);
      return;
    }
    const mime = /^image\//i.test(String(response.mimeType || ''))
      ? String(response.mimeType)
      : 'image/jpeg';
    const data = `data:${mime};base64,${response.base64}`;
    if (historyArtCache.size > 80) historyArtCache.clear();
    historyArtCache.set(safeUrl, data);
    await octo.ui.window
      .postMessage(HISTORY_WINDOW_ID, { type: 'art', key: safeKey, url: safeUrl, data })
      .catch(() => null);
  } catch (error) {
    slog('historyArt:error', String((error && error.message) || error));
  } finally {
    historyArtPending.delete(safeUrl);
  }
}

export async function handleHistoryWindowMessage(data) {
  if (!data || typeof data !== 'object') return;
  const type = String(data.type || '');
  if (type === 'ready' || type === 'refresh') {
    await sendHistoryState();
    backfillHistoryAuthors().catch(() => null);
    return;
  }
  if (type === 'save-settings') {
    await saveMenuSettings(data.values);
    return;
  }
  if (type === 'favorite') {
    await updateHistoryGroup(data.key, () => ({ favorite: data.favorite === true }));
    return;
  }
  if (type === 'edit-tags') {
    const current = Array.isArray(data.tags) ? data.tags.join(', ') : '';
    const typed = await octo.ui.prompt({
      title: 'Теги трека',
      message: 'Введите теги через запятую. Пустое поле очистит теги.',
      placeholder: 'любимое, танцы, фон',
      defaultValue: current,
    });
    if (typed === null || typed === undefined) return;
    const tags = normalizeTags(typed);
    await updateHistoryGroup(data.key, () => ({ tags }));
    return;
  }
  if (type === 'edit-note') {
    const typed = await octo.ui.prompt({
      title: 'Заметка к треку',
      message: 'Короткая заметка сохранится для всех вхождений этого трека.',
      placeholder: 'Например: припев из клипа',
      defaultValue: String(data.note || ''),
    });
    if (typed === null || typed === undefined) return;
    await updateHistoryGroup(data.key, () => ({ note: String(typed).slice(0, 500) }));
    return;
  }
  if (type === 'setting-action') {
    const key = String(data.key || '');
    if (key === 'hotkey_action') await changeShortcut();
    else if (key === 'export_action') await exportCsv();
    await sendHistoryState();
    return;
  }
  if (type === 'request-art') {
    await sendHistoryArt(data.key, data.url);
    return;
  }
  if (type === 'open-shazam') {
    const url = String(data.url || '');
    if (!/^https:\/\/(?:www\.)?shazam\.com\//i.test(url)) return;
    try {
      await octo.openExternal(url);
    } catch {
      await octo.clipboard.write(url).catch(() => {});
      await octo.notify('Ссылка на Shazam скопирована');
    }
    return;
  }
  if (type === 'search-tiktok') {
    const query = String(data.line || '')
      .replace(/\s*\([^)]*\)\s*$/, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 120);
    if (!query) return;
    try {
      await octo.navigate(`https://www.tiktok.com/search?q=${encodeURIComponent(query)}`);
      await octo.notify('Открываю поиск в TikTok');
    } catch {
      await octo.notify('Не удалось открыть поиск');
    }
    return;
  }
  if (type === 'open-post') {
    const url = String(data.url || '');
    if (!isTikTokUrl(url)) {
      await octo.notify('Ссылка на ролик не сохранилась');
      return;
    }
    try {
      await octo.navigate(url);
      await octo.notify('Открываю ролик');
    } catch {
      await octo.notify('Не удалось открыть ролик');
    }
    return;
  }
  if (type === 'copy') {
    const text = String(data.text || '').slice(0, 100_000);
    if (!text) return;
    await octo.clipboard.write(text).catch(() => {});
    await octo.notify('Скопировано');
    return;
  }
  if (type === 'delete') {
    if (!runtime.historyAllowDelete) {
      await octo.notify('Удаление истории выключено в настройках');
      return;
    }
    const ids = new Set(
      (Array.isArray(data.ids) ? data.ids : [data.id])
        .map((value) => String(value || ''))
        .filter(Boolean)
        .slice(0, 100),
    );
    if (!ids.size) return;
    const ok = await octo.ui.confirm({
      title: 'Удалить записи?',
      message: `Удалить ${ids.size} записей из истории распознавания?`,
      confirmText: 'Удалить',
      cancelText: 'Отмена',
    });
    if (!ok) return;
    const raw = await withTimeout(octo.storage.get(HISTORY_KEY), 5000, null).catch(() => null);
    const entries = readHistoryEntries(raw);
    const kept = entries.filter((item) => !ids.has(item.id));
    await withTimeout(octo.storage.set(HISTORY_KEY, kept), 5000, null).catch(() => {});
    await octo.notify(`Удалено: ${entries.length - kept.length}`);
    await sendHistoryState();
  }
}

export async function openHistoryWindow() {
  const windowApi = octo.ui.window;
  if (!windowApi || typeof windowApi['open'] !== 'function') {
    await octo.notify('Окно истории недоступно');
    return;
  }
  if (!offHistoryWindowMessage && typeof windowApi['onMessage'] === 'function') {
    offHistoryWindowMessage = windowApi['onMessage'](({ id, data }) => {
      if (String(id || '') !== HISTORY_WINDOW_ID) return;
      handleHistoryWindowMessage(data).catch((error) => {
        slog('historyWindow:error', String((error && error.message) || error));
      });
    });
  }
  const opened = await withTimeout(
    windowApi['open']({
      id: HISTORY_WINDOW_ID,
      file: 'history.html',
      title: 'Shazam · меню',
      width: 820,
      height: 780,
      minWidth: 520,
      minHeight: 480,
    }),
    10_000,
    null,
    'historyWindowOpen',
  );
  // octo.ui.window.open возвращает сам результат {id, open, reused},
  // а ошибку бросает исключением; поля ok здесь нет.
  if (!opened) {
    await octo.notify('Не удалось открыть историю');
    return;
  }
  await sendHistoryState();
  backfillHistoryAuthors().catch(() => null);
}

export async function showMenu() {
  await openHistoryWindow();
}

export async function refreshHistoryWindow() {
  if (!octo.ui.window || typeof octo.ui.window.isOpen !== 'function') return;
  const open = await octo.ui.window.isOpen(HISTORY_WINDOW_ID).catch(() => false);
  if (open) await sendHistoryState().catch(() => null);
}

export async function closeHistoryWindow() {
  if (typeof offHistoryWindowMessage === 'function') {
    try {
      offHistoryWindowMessage();
    } catch {
      /* обработчик уже снят */
    }
    offHistoryWindowMessage = null;
  }
  if (octo.ui.window && typeof octo.ui.window.close === 'function') {
    await octo.ui.window.close(HISTORY_WINDOW_ID).catch(() => {});
  }
}

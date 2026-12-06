import { AUTHOR_CACHE_KEY, HISTORY_KEY, MAX_HISTORY } from './config.js';
import { withTimeout } from './logger.js';
import { authorFromPostUrl, postIdOf, postKindOf } from './post-url.js';

let authorCache = null;
let authorCachePromise = null;
let authorSaveTimer = null;

export async function loadAuthorCache() {
  if (authorCache) return authorCache;
  if (!authorCachePromise) {
    authorCachePromise = withTimeout(octo.storage.get(AUTHOR_CACHE_KEY), 5000, null, 'authorCache')
      .then((stored) => {
        authorCache =
          stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {};
        return authorCache;
      })
      .catch(() => {
        authorCache = {};
        return authorCache;
      });
  }
  return authorCachePromise;
}

function scheduleAuthorSave() {
  if (authorSaveTimer) return;
  authorSaveTimer = setTimeout(() => {
    authorSaveTimer = null;
    if (!authorCache) return;
    octo.storage.set(AUTHOR_CACHE_KEY, authorCache).catch(() => {});
  }, 700);
}

export function cachedAuthor(postId) {
  const id = String(postId || '');
  return id && authorCache ? String(authorCache[id] || '') : '';
}

export async function rememberAuthor(postId, author) {
  const id = String(postId || '');
  const name = String(author || '')
    .replace(/^@/, '')
    .trim()
    .slice(0, 60);
  if (!id || !name) return;
  const cache = await loadAuthorCache();
  if (cache[id] === name) return;
  cache[id] = name;
  scheduleAuthorSave();
}

export function normalizeTags(raw) {
  const list = Array.isArray(raw)
    ? raw
    : String(raw || '')
        .split(',')
        .map((value) => value.trim());
  return [...new Set(list.map((value) => String(value || '').trim()).filter(Boolean))]
    .slice(0, 12)
    .map((value) => value.slice(0, 24));
}

export function groupKeyOf(line) {
  return String(line || '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

export function historyEntry(raw, index = 0) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const at = Number(item.at) || 0;
  const isLive = Boolean(item.isLive) || String(item.kind || '').toLowerCase() === 'live';
  const url = String(item.url || item.videoUrl || '');
  const postId = postIdOf(url) || String(item.postId || '');
  const cachedAuthor = postId && authorCache ? authorCache[postId] : '';
  const author =
    String(item.author || '').replace(/^@/, '').trim() ||
    authorFromPostUrl(url) ||
    String(cachedAuthor || '').replace(/^@/, '').trim();
  const postKind = postKindOf(url, item.postKind || (isLive ? 'live' : 'video'));
  return {
    id: historyIdOf({ ...item, at, line: item.line }) || `entry-${at}-${index}`,
    line: String(item.line || 'Без названия').slice(0, 240),
    at,
    author: author.slice(0, 120),
    postId,
    url,
    kind: String(item.kind || postKind).slice(0, 24),
    postKind,
    isLive: isLive || postKind === 'live',
    source: String(item.source || 'shazam').slice(0, 24),
    art: String(item.art || ''),
    shazamUrl: String(item.shazamUrl || ''),
    failed: item.failed === true,
    reason: String(item.reason || '').slice(0, 300),
    favorite: item.favorite === true,
    tags: normalizeTags(item.tags),
    note: String(item.note || '').slice(0, 500),
  };
}

export function readHistoryEntries(raw) {
  const list = Array.isArray(raw) ? raw : [];
  return list.map((item, index) => historyEntry(item, index)).filter((item) => item.line);
}

export function historyGroups(entries) {
  const groups = new Map();
  for (const item of entries) {
    const key = item.failed
      ? `!fail:${groupKeyOf(item.reason || item.line)}:${item.postId || item.url || item.at}`
      : groupKeyOf(item.line);
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        line: item.line,
        failed: item.failed,
        reason: item.reason || '',
        author: item.author,
        authors: new Set(),
        tags: new Set(),
        note: '',
        favorite: false,
        artUrl: item.art || '',
        shazamUrl: item.shazamUrl || '',
        lastAt: item.at,
        occurrences: [],
      };
      groups.set(key, group);
    }
    if (!group.author && item.author) group.author = item.author;
    if (!group.reason && item.reason) group.reason = item.reason;
    if (item.author) group.authors.add(item.author);
    if (item.favorite) group.favorite = true;
    if (!group.note && item.note) group.note = item.note;
    for (const tag of item.tags) group.tags.add(tag);
    if (item.art && !group.artUrl) group.artUrl = item.art;
    if (item.shazamUrl && !group.shazamUrl) group.shazamUrl = item.shazamUrl;
    if (item.at > group.lastAt) group.lastAt = item.at;
    group.occurrences.push(item);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    authors: [...group.authors],
    tags: [...group.tags],
    occurrences: group.occurrences.sort((a, b) => b.at - a.at),
    count: group.occurrences.length,
  }));
}

export async function recordFailure(reason, info = {}) {
  const message = String(reason || 'Причина не записана').slice(0, 300);
  await pushHistory('Не распознано', {
    ...info,
    failed: true,
    reason: message,
    kind: 'failed',
    source: info.source || 'shazam',
  }).catch(() => {});
}

export async function pushHistory(line, info = {}) {
  await loadAuthorCache();
  const stored = await withTimeout(octo.storage.get(HISTORY_KEY), 5000, null).catch(() => null);
  const history = Array.isArray(stored) ? stored : [];
  const at = Date.now();
  const url = String(info.url || '');
  const postId = postIdOf(url);
  const author =
    String(info.author || '').replace(/^@/, '').trim() || authorFromPostUrl(url);
  if (author && postId) await rememberAuthor(postId, author);
  history.unshift({
    id: `${at.toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    line,
    at,
    author,
    postId,
    url,
    kind: info.kind || 'video',
    postKind: postKindOf(url, info.postKind || (info.isLive ? 'live' : 'video')),
    isLive: Boolean(info.isLive),
    source: info.source || 'shazam',
    art: info.art || '',
    shazamUrl: info.shazamUrl || '',
    failed: info.failed === true,
    reason: String(info.reason || '').slice(0, 300),
    favorite: info.favorite === true,
    tags: normalizeTags(info.tags),
    note: String(info.note || '').slice(0, 500),
  });
  await withTimeout(octo.storage.set(HISTORY_KEY, history.slice(0, MAX_HISTORY)), 5000, null).catch(
    () => {},
  );
}

export function historyIdOf(item) {
  const existing = String((item && item.id) || '').trim();
  if (existing) return existing;
  const base = `${Number(item && item.at) || 0}:${String((item && item.line) || '')}:${String((item && item.url) || '')}`;
  let hash = 2166136261;
  for (let index = 0; index < base.length; index += 1) {
    hash ^= base.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return `old-${(hash >>> 0).toString(36)}`;
}

export async function flushAuthorCache() {
  if (authorSaveTimer) {
    clearTimeout(authorSaveTimer);
    authorSaveTimer = null;
  }
  if (authorCache) {
    await octo.storage.set(AUTHOR_CACHE_KEY, authorCache).catch(() => {});
  }
}

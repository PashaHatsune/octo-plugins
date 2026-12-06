import { HISTORY_KEY } from './config.js';
import { runtime } from './state.js';
import { withTimeout } from './logger.js';
import { loadAuthorCache, readHistoryEntries } from './history-store.js';
import { recognize } from './recognition.js';

function normalizeCombo(raw) {
  const parts = String(raw || '')
    .trim()
    .split('+')
    .map((part) => part.trim().toLowerCase());
  if (parts.length < 2) return null;
  const key = parts.pop();
  if (
    !/^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|space|arrow(?:up|down|left|right)|enter|escape|tab|backspace|delete|home|end|pageup|pagedown|insert|\[|\]|;|'|,|\.|\/|\\|`|-|=)$/.test(
      key,
    )
  ) {
    return null;
  }
  const aliases = {
    ctrl: 'Ctrl',
    control: 'Ctrl',
    cmd: 'Cmd',
    meta: 'Cmd',
    command: 'Cmd',
    alt: 'Alt',
    option: 'Alt',
    shift: 'Shift',
  };
  const modifiers = [];
  for (const part of parts) {
    const value = aliases[part];
    if (!value || modifiers.includes(value)) return null;
    modifiers.push(value);
  }
  if (!modifiers.some((item) => item !== 'Shift')) return null;
  const keyName =
    key === 'space'
      ? 'Space'
      : key.startsWith('arrow')
        ? `Arrow${key.slice(5, 6).toUpperCase()}${key.slice(6)}`
        : key.toUpperCase();
  return [...modifiers, keyName].join('+');
}

export async function registerPanelRows() {
  await octo.ui.removePanelRow('recognize').catch(() => {});
  await octo.ui.removePanelRow('recognize-audio').catch(() => {});
  await octo.ui.panelRow({
    id: 'recognize',
    label: '🎵 | Распознать',
    description: `Метаданные или Shazam. Хоткей: ${runtime.hotkey}.`,
    run: () => recognize(),
  });
  await octo.ui.panelRow({
    id: 'recognize-audio',
    label: '🎙 | Распознать + сохранить отрывок',
    description: 'Если трек не найден, записанный отрывок сохранится в WAV.',
    run: () => recognize({ saveAudio: true }),
  });
}

export async function changeShortcut() {
  let combo = '';
  try {
    combo = await octo.page.run(`
      return new Promise(function (resolve) {
        function finish(value) {
          document.removeEventListener('keydown', onKey, true);
          clearTimeout(timer);
          if (globalThis.__octoMusicHotkeyCleanup === cleanup) globalThis.__octoMusicHotkeyCleanup = null;
          resolve(value);
        }
        function cleanup() {
          document.removeEventListener('keydown', onKey, true);
          clearTimeout(timer);
          resolve('');
        }
        function onKey(event) {
          var key = event.key;
          if (['Control', 'Alt', 'Shift', 'Meta'].indexOf(key) >= 0) return;
          if (!event.ctrlKey && !event.altKey && !event.metaKey) {
            finish('');
            return;
          }
          var parts = [];
          if (event.ctrlKey) parts.push('Ctrl');
          if (event.altKey) parts.push('Alt');
          if (event.metaKey) parts.push('Cmd');
          if (event.shiftKey) parts.push('Shift');
          if (key === ' ') key = 'Space';
          else if (/^F\\d+$/.test(key)) {}
          else if (/^Arrow(Up|Down|Left|Right)$/.test(key)) {}
          else if (/^(Enter|Escape|Tab|Backspace|Delete|Home|End|PageUp|PageDown|Insert)$/.test(key)) {}
          else if (key.length === 1) key = key.toUpperCase();
          else { finish(''); return; }
          parts.push(key);
          finish(parts.join('+'));
        }
        var timer = setTimeout(function () { finish(''); }, 4500);
        document.addEventListener('keydown', onKey, true);
        globalThis.__octoMusicHotkeyCleanup = cleanup;
      });
    `);
  } catch {
    combo = '';
  }
  combo = normalizeCombo(combo) || '';
  if (!combo) {
    const typed = await octo.ui.prompt({
      title: 'Новый хоткей распознавания',
      message:
        'Не получилось поймать нажатие. Введите сочетание вручную, например Ctrl+Shift+R или Ctrl+N.',
      placeholder: 'Ctrl+Shift+R',
      defaultValue: runtime.hotkey,
    });
    if (!typed) return;
    combo = normalizeCombo(typed);
    if (!combo) {
      await octo.notify('Некорректное сочетание: нужен Ctrl/Alt/Cmd и клавиша');
      return;
    }
  }
  try {
    await octo.shortcuts.remove('recognize');
    await octo.shortcuts.add({
      id: 'recognize',
      title: '🎵 | Распознать',
      accelerator: combo,
      run: () => recognize(),
    });
    runtime.hotkey = combo;
    await octo.storage.set('shortcut.v1', combo);
    await registerPanelRows();
    await octo.notify(`Новый хоткей: ${combo}`);
  } catch (error) {
    await octo.shortcuts
      .add({
        id: 'recognize',
        title: '🎵 | Распознать',
        accelerator: runtime.hotkey,
        run: () => recognize(),
      })
      .catch(() => {});
    await octo.notify(`Не удалось назначить ${combo}: ${error.message}`);
  }
}

export async function exportCsv() {
  await loadAuthorCache();
  const raw = (await octo.storage.get(HISTORY_KEY)) || [];
  const history = readHistoryEntries(raw);
  if (!history.length) {
    await octo.notify('История пуста');
    return;
  }
  const cell = (value) => `"${String(value == null ? '' : value).replace(/"/g, '""')}"`;
  const rows = [
    'source,title,author,url,shazam_url,date,favorite,tags,note',
    ...history.map((item) =>
      [
        item.source || 'shazam',
        item.line,
        item.author || '',
        item.url || '',
        item.shazamUrl || '',
        new Date(item.at).toISOString(),
        item.favorite ? 'yes' : 'no',
        item.tags.join(', '),
        item.note || '',
      ]
        .map(cell)
        .join(','),
    ),
  ];
  const csv = `\ufeff${rows.join('\n')}\n`;
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `shazam-history-${stamp}.csv`;

  // Старый хост без downloads.save: не теряем экспорт, но это уже не основной путь.
  if (typeof octo.downloads.save !== 'function') {
    await octo.clipboard.write(csv).catch(() => {});
    await octo.notify('downloads.save недоступен: CSV скопирован в буфер');
    return;
  }

  const saved = await withTimeout(
    octo.downloads.save({
      filename,
      data: csv,
      mimeType: 'text/csv;charset=utf-8',
      saveAs: true,
      silent: true,
    }),
    120_000,
    null,
    'downloads.save',
  );
  if (!saved || !saved.ok) {
    await octo.notify(`Не удалось сохранить CSV: ${(saved && saved.error) || 'ошибка'}`);
    return;
  }
  const result = saved.result || {};
  if (result.state === 'cancelled') {
    await octo.notify('Сохранение CSV отменено');
    return;
  }
  await octo.notify(`CSV сохранён: ${result.path || result.filename || filename}`);
}

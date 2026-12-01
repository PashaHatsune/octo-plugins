import './shazam-api.min.js';

// Минимальный плагин: записать несколько секунд звука текущего ролика,
// построить подпись Shazam прямо в окне плагина и отправить её через
// разрешённый мост octo.net.fetch. Никаких релеев, ключей и внешних пакетов.

const HISTORY_KEY = 'history';
const CONSENT_KEY = 'consent.v1';
const MAX_HISTORY = 30;

let seconds = 5;
let language = '';
let autoCopy = true;
let busy = false;
let hotkey = 'Ctrl+Shift+Z';

function readSettings() {
  const values = octo.settings.get();
  const number = Number(values.record_seconds);
  seconds = number === 5 || number === 10 ? number : 10;
  language = String(values.language || '')
    .trim()
    .slice(0, 8)
    .toLowerCase();
  autoCopy = values.auto_copy !== false;
}

// Запись делится на два вызова page.run: один запускает сбор сэмплов,
// второй забирает результат. Так 10 секунд укладываются в лимит в 10 с на вызов.
const CAPTURE_START = `
var videos = document.querySelectorAll('video');
var best = null;
var bestArea = -1;
for (var i = 0; i < videos.length; i += 1) {
  var rect = videos[i].getBoundingClientRect();
  var visible = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)) *
    Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
  if (videos[i].readyState > 0 && !videos[i].paused && visible > bestArea) {
    best = videos[i];
    bestArea = visible;
  }
}
if (!best) return { ok: false, diag: 'no-video' };
var stream = null;
try {
  stream = best.captureStream ? best.captureStream() : best.mozCaptureStream();
} catch (error) {
  return { ok: false, diag: 'stream-error' };
}
if (!stream || !stream.getAudioTracks().length) return { ok: false, diag: 'no-track' };
try {
  var context = new AudioContext({ sampleRate: 8000 });
  var source = context.createMediaStreamSource(stream);
  var processor = context.createScriptProcessor(2048, 1, 1);
  var parts = [];
  var total = 0;
  processor.onaudioprocess = function (event) {
    var input = event.inputBuffer.getChannelData(0);
    var copy = new Float32Array(input.length);
    copy.set(input);
    parts.push(copy);
    total += input.length;
  };
  source.connect(processor);
  processor.connect(context.destination);
  globalThis.__octoMusicCapture = {
    context: context,
    source: source,
    processor: processor,
    parts: parts,
    count: function () { return total; }
  };
  return { ok: true, tracks: stream.getAudioTracks().length };
} catch (error) {
  return { ok: false, diag: 'audio-error' };
}
`;

const CAPTURE_STOP = `
var state = globalThis.__octoMusicCapture;
if (!state) return { b64: '', diag: 'no-capture' };
try {
  state.processor.onaudioprocess = null;
  state.processor.disconnect();
  state.context.close().catch(function () {});
} catch (error) {
  /* уже закрыто */
}
var parts = state.parts;
var total = state.count();
globalThis.__octoMusicCapture = null;
if (!parts.length || !total) return { b64: '', diag: 'no-samples' };
var pcm = new Int16Array(total);
var offset = 0;
for (var p = 0; p < parts.length; p += 1) {
  var part = parts[p];
  for (var i = 0; i < part.length && offset < total; i += 1) {
    var value = part[i] < -1 ? -1 : part[i] > 1 ? 1 : part[i];
    pcm[offset] = Math.round(value * 32767);
    offset += 1;
  }
}
var bytes = new Uint8Array(pcm.buffer);
var binary = '';
for (var b = 0; b < bytes.length; b += 1) binary += String.fromCharCode(bytes[b]);
var layer = document.querySelector('[data-e2e="anchoring-description-layer"]');
var author = layer && layer.textContent
  ? layer.textContent.replace(/\\s+/g, ' ').trim().split(' ')[0].replace(/[^A-Za-z0-9._]/g, '').slice(0, 60)
  : '';
var wrapper = document.querySelector('[id^="xgwrapper-0-"]');
var match = wrapper && /^xgwrapper-0-(\\d+)$/.exec(wrapper.id || '');
var videoUrl = match && author
  ? 'https://www.tiktok.com/@' + author + '/video/' + match[1]
  : '';
return {
  b64: btoa(binary),
  pageUrl: String(document.URL || ''),
  videoUrl: videoUrl,
  author: author,
  samples: total,
  diag: 'ok'
};
`;

function base64ToBytes(value) {
  const binary = atob(String(value || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Библиотека Shazam зовёт globalThis.fetch. В песочнице прямой сети нет,
// поэтому подменяем её на разрешённый мост с таким же минимальным интерфейсом.
globalThis.fetch = async function shazamFetch(url, options) {
  const response = await octo.net.fetch(String(url), {
    method: options && options.method ? options.method : 'GET',
    headers: options && options.headers ? options.headers : undefined,
    body: options && options.body !== undefined ? options.body : undefined,
  });
  return {
    ok: Boolean(response.ok),
    status: Number(response.status),
    url: response.url,
    text: async () => response.text,
    json: async () => JSON.parse(response.text),
  };
};

async function ensureConsent() {
  if (await octo.storage.get(CONSENT_KEY)) return true;
  const ok = await octo.ui.confirm({
    title: 'Распознать музыку',
    message:
      `Плагин запишет ${seconds} с звука текущего ролика и отправит подпись на сервер Shazam (amp.shazam.com). ` +
      'Ни cookies, ни аккаунт, ни другие данные не передаются. Продолжить?',
    confirmText: 'Отправить',
    cancelText: 'Отмена',
  });
  if (!ok) return false;
  await octo.storage.set(CONSENT_KEY, true);
  return true;
}

async function recognize() {
  if (busy) {
    await octo.notify('Распознавание уже идёт');
    return;
  }
  busy = true;
  try {
    if (!(await ensureConsent())) return;
    // Один канал фидбэка: плашка. Сначала прогресс, потом результат.
    await octo.ui.overlay.show({
      text: `🎵 Распознаю музыку… (${seconds} с)`,
      timeoutMs: Math.min(15000, seconds * 1000 + 2000),
    });
    const started = await octo.page.run(CAPTURE_START);
    if (!started || !started.ok) {
      await octo.notify(`Не удалось начать запись: ${(started && started.diag) || 'нет доступа'}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
    const captured = await octo.page.run(CAPTURE_STOP);
    const encoded = captured && captured.b64 ? captured.b64 : '';
    if (!encoded) {
      const reason = captured && captured.diag ? captured.diag : 'нет звука';
      await octo.notify(`Не удалось записать звук: ${reason}`);
      return;
    }
    const bytes = base64ToBytes(encoded);
    const pcm8 = new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
    const pcm16 = new Int16Array(pcm8.length * 2);
    for (let i = 0; i < pcm8.length; i += 1) {
      pcm16[i * 2] = pcm8[i];
      pcm16[i * 2 + 1] = pcm8[i];
    }
    const samples = self.ShazamAPI.s16LEToSamplesArray(new Uint8Array(pcm16.buffer));
    const lang = language || String(navigator.language || 'en').split('-')[0] || 'en';
    const response = await new self.ShazamAPI.Shazam({ language: lang }).fullRecognizeSong(samples);
    if (!response || !response.track) {
      await octo.notify('Музыка не распознана');
      return;
    }
    const track = response.track;
    const album =
      track.sections && track.sections[0] && track.sections[0].metadata
        ? track.sections[0].metadata[0] && track.sections[0].metadata[0].text
        : '';
    const title = String(track.title || '').slice(0, 160);
    const artist = String(track.subtitle || '').slice(0, 160);
    const line = `${artist} — ${title}${album ? ` (${String(album).slice(0, 80)})` : ''}`;
    await octo.ui.overlay.show({
      text: `🎵 Распознано: ${line.slice(0, 180)}`,
      timeoutMs: 5000,
    });
    if (autoCopy) await octo.clipboard.write(line).catch(() => {});
    const history = (await octo.storage.get(HISTORY_KEY)) || [];
    history.unshift({
      line,
      at: Date.now(),
      author: captured.author || '',
      url: captured.videoUrl || captured.pageUrl || '',
      art: track.share && track.share.image ? track.share.image : '',
    });
    await octo.storage.set(HISTORY_KEY, history.slice(0, MAX_HISTORY)).catch(() => {});
  } catch (error) {
    const message = String(error && error.message ? error.message : error).slice(0, 200);
    octo.log('распознавание:', message);
    await octo.notify(`Ошибка распознавания: ${message}`).catch(() => {});
  } finally {
    busy = false;
  }
}

async function showHistory() {
  const history = (await octo.storage.get(HISTORY_KEY)) || [];
  if (!history.length) {
    await octo.notify('История пуста');
    return;
  }
  const pick = await octo.ui.pick({
    title: 'Распознанная музыка',
    items: history.slice(0, 12).map((item) => ({
      value: item.line,
      label: item.line.slice(0, 70),
      description: `${item.author || ''} · ${new Date(item.at).toLocaleString()}`.trim(),
    })),
  });
  if (!pick) return;
  const item = history.find((entry) => entry.line === pick);
  const action = await octo.ui.pick({
    title: pick.slice(0, 70),
    items: [
      { value: 'copy', label: 'Скопировать ссылку на видео' },
      { value: 'open', label: 'Перейти на видео' },
    ],
  });
  if (!action) return;
  if (!item || !item.url) {
    await octo.notify('Ссылка на этот ролик не сохранилась');
    return;
  }
  if (action === 'copy') {
    await octo.clipboard.write(item.url).catch(() => {});
    await octo.notify('Ссылка на видео скопирована');
  } else {
    try {
      await octo.navigate(item.url);
      await octo.notify('Открываю ролик');
    } catch {
      await octo.notify('Не удалось открыть ролик');
    }
  }
}

function normalizeCombo(raw) {
  const parts = String(raw || '')
    .trim()
    .split('+')
    .map((part) => part.trim().toLowerCase());
  if (parts.length < 2) return null;
  const key = parts.pop();
  if (
    !/^(?:[a-z0-9]|f(?:[1-9]|1[0-9]|2[0-4])|space|arrow(?:up|down|left|right)|enter|escape|tab|backspace|delete|home|end|pageup|pagedown|insert)$/.test(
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
        : key.length === 1
          ? key.toUpperCase()
          : key.toUpperCase();
  return [...modifiers, keyName].join('+');
}

async function changeShortcut() {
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
      defaultValue: hotkey,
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
      title: 'Распознать музыку в ролике',
      accelerator: combo,
      run: recognize,
    });
    hotkey = combo;
    await octo.storage.set('shortcut.v1', combo);
    await octo.notify(`Новый хоткей: ${combo}`);
  } catch (error) {
    await octo.shortcuts
      .add({
        id: 'recognize',
        title: 'Распознать музыку в ролике',
        accelerator: hotkey,
        run: recognize,
      })
      .catch(() => {});
    await octo.notify(`Не удалось назначить ${combo}: ${error.message}`);
  }
}

async function exportCsv() {
  const history = (await octo.storage.get(HISTORY_KEY)) || [];
  if (!history.length) {
    await octo.notify('История пуста');
    return;
  }
  const cell = (value) => `"${String(value == null ? '' : value).replace(/"/g, '""')}"`;
  const rows = [
    'title,author,url,date',
    ...history.map((item) =>
      [item.line, item.author || '', item.url || '', new Date(item.at).toISOString()]
        .map(cell)
        .join(','),
    ),
  ];
  await octo.clipboard.write(rows.join('\n')).catch(() => {});
  await octo.notify(`CSV скопирован: ${history.length} записей`);
}

async function resetConsent() {
  await octo.storage.remove(CONSENT_KEY).catch(() => {});
  await octo.notify('Согласие сброшено');
}

octo.onActivate(async () => {
  readSettings();
  const savedHotkey = await octo.storage.get('shortcut.v1');
  if (typeof savedHotkey === 'string' && /^[A-Za-z]/.test(savedHotkey)) hotkey = savedHotkey;
  await octo.commands.add({
    id: 'reset',
    title: 'Сбросить согласие на отправку аудио',
    run: resetConsent,
  });
  await octo.ui.panelRow({
    id: 'recognize',
    label: '🎵 Распознать музыку',
    description: `Запись → Shazam → трек. Хоткей: ${hotkey}.`,
    run: recognize,
  });
  await octo.ui.panelRow({
    id: 'history',
    label: '🎵 История музыки',
    description: 'Ранее распознанные треки и ссылки на ролики.',
    run: showHistory,
  });
  await octo.shortcuts.add({
    id: 'recognize',
    title: 'Распознать музыку в ролике',
    accelerator: hotkey,
    run: recognize,
  });
  await octo.ui.contextMenu.add({
    id: 'recognize',
    title: '🎵 Распознать музыку',
    description: 'Определить трек в этом ролике через Shazam.',
    run: recognize,
  });
});

octo.onSettingsChange(() => {
  readSettings();
});

octo.onSettingAction((key) => {
  if (key === 'hotkey_action') changeShortcut().catch(() => {});
  else if (key === 'export_action') exportCsv().catch(() => {});
});

octo.onDeactivate(async () => {
  // Снимаем временные слушатели и останавливаем захват в изолированном мире.
  try {
    await octo.page.run(`
      try {
        var state = globalThis.__octoMusicCapture;
        if (state) {
          state.processor.onaudioprocess = null;
          state.processor.disconnect();
          state.context.close().catch(function () {});
        }
        globalThis.__octoMusicCapture = null;
      } catch (error) { /* страница уже перезагружена */ }
      if (globalThis.__octoMusicHotkeyCleanup) {
        globalThis.__octoMusicHotkeyCleanup();
        globalThis.__octoMusicHotkeyCleanup = null;
      }
      return true;
    `);
  } catch {
    /* страница недоступна */
  }
  const tasks = [];
  for (const id of ['reset']) {
    tasks.push(octo.commands.remove(id).catch(() => {}));
  }
  tasks.push(octo.ui.removePanelRow('recognize').catch(() => {}));
  tasks.push(octo.ui.removePanelRow('history').catch(() => {}));
  tasks.push(octo.shortcuts.remove('recognize').catch(() => {}));
  tasks.push(octo.ui.contextMenu.remove('recognize').catch(() => {}));
  await Promise.allSettled(tasks);
});

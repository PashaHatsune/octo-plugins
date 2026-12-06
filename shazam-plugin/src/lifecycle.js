import { runtime } from './state.js';
import { readSettings } from './settings.js';
import { registerPanelRows, changeShortcut, exportCsv } from './actions.js';
import { cancelRecognition, recognize } from './recognition.js';
import { closeHistoryWindow, refreshHistoryWindow, showMenu } from './menu.js';
import { flushAuthorCache } from './history-store.js';

export function start() {
let offVideoChange = null;

octo.onActivate(async () => {
  readSettings();
  const savedHotkey = await octo.storage.get('shortcut.v1');
  if (typeof savedHotkey === 'string' && /^[A-Za-z]/.test(savedHotkey)) runtime.hotkey = savedHotkey;
  // Граница «текущего поста»: всё, что загрузилось раньше, — не его звук.
  if (typeof octo.page.onVideoChange === 'function') {
    offVideoChange = octo.page.onVideoChange(() => {
      runtime.currentPostSince = Date.now();
    });
  }
  // Команды и строки панели с одинаковыми названиями дублируются в меню
  // плагина: Octo показывает оба типа регистраций. Оставляем строки панели
  // для «Распознать»/«Сохранить отрывок»/«Меню», а командами оставляем
  // только те действия, которых нет в панели.
  await octo.commands.remove('recognize').catch(() => {});
  await octo.commands.remove('recognize-audio').catch(() => {});
  await octo.commands.remove('menu').catch(() => {});
  await octo.commands.remove('history').catch(() => {});
  await octo.commands.add({
    id: 'recognize-shazam',
    title: '🎧 | Распознать, игнорируя мету',
    run: () => recognize({ forceShazam: true }),
  });
  await octo.commands.add({
    id: 'cancel',
    title: '⏹ | Остановить распознавание',
    run: cancelRecognition,
  });
  // Старое отдельное окно истории больше не нужно: всё внутри «Меню».
  await octo.ui.removePanelRow('history').catch(() => {});
  await octo.ui.removePanelRow('menu').catch(() => {});
  await registerPanelRows();
  await octo.ui.panelRow({
    id: 'menu',
    label: '☰ | Меню',
    description: 'История распознавания, обложки, поиск и настройки плагина в одном окне.',
    run: showMenu,
  });
  await octo.shortcuts.add({
    id: 'recognize',
    title: '🎵 | Распознать',
    accelerator: runtime.hotkey,
    run: () => recognize(),
  });
  await octo.ui.contextMenu.add({
    id: 'recognize',
    title: '🎵 | Распознать',
    description: 'Определить трек из метаданных или через Shazam.',
    run: () => recognize(),
  });
  await octo.ui.contextMenu.add({
    id: 'recognize-shazam',
    title: '🎧 | Распознать, игнорируя мету',
    description: 'Принудительно прослушать звук, если метаданные неверны.',
    run: () => recognize({ forceShazam: true }),
  });
  await octo.ui.contextMenu.add({
    id: 'recognize-audio',
    title: '🎙 | Распознать + сохранить отрывок',
    description: 'Не нашли трек — записанный отрывок останется WAV-файлом в загрузках.',
    run: () => recognize({ saveAudio: true }),
  });
});

octo.onSettingsChange(() => {
  readSettings();
  refreshHistoryWindow().catch(() => {});
});

octo.onSettingAction((key) => {
  if (key === 'hotkey_action') changeShortcut().catch(() => {});
  else if (key === 'export_action') exportCsv().catch(() => {});
});

octo.onDeactivate(async () => {
  runtime.cancelRequested = true;
  await flushAuthorCache();
  if (typeof offVideoChange === 'function') offVideoChange();
  offVideoChange = null;
  await closeHistoryWindow();
  try {
    await octo.page.run(`
      try {
        var state = globalThis.__octoMusicCapture;
        if (state) {
          state.processor.onaudioprocess = null;
          state.processor.disconnect();
          if (state.source) state.source.disconnect();
          if (state.gain) state.gain.disconnect();
          state.context.close().catch(function () {});
        }
        globalThis.__octoMusicCapture = null;
      } catch (error) {}
      if (globalThis.__octoMusicHotkeyCleanup) {
        globalThis.__octoMusicHotkeyCleanup();
        globalThis.__octoMusicHotkeyCleanup = null;
      }
      return true;
    `);
  } catch {
    /* страница недоступна */
  }
  await Promise.allSettled([
    octo.commands.remove('recognize').catch(() => {}),
    octo.commands.remove('recognize-shazam').catch(() => {}),
    octo.commands.remove('recognize-audio').catch(() => {}),
    octo.commands.remove('cancel').catch(() => {}),
    octo.commands.remove('menu').catch(() => {}),
    octo.commands.remove('history').catch(() => {}),
    octo.commands.remove('reset').catch(() => {}),
    octo.ui.removePanelRow('recognize').catch(() => {}),
    octo.ui.removePanelRow('recognize-audio').catch(() => {}),
    octo.ui.removePanelRow('menu').catch(() => {}),
    octo.ui.removePanelRow('history').catch(() => {}),
    octo.shortcuts.remove('recognize').catch(() => {}),
    octo.ui.contextMenu.remove('recognize').catch(() => {}),
    octo.ui.contextMenu.remove('recognize-shazam').catch(() => {}),
    octo.ui.contextMenu.remove('recognize-audio').catch(() => {}),
  ]);
});

}

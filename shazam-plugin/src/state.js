// Общее изменяемое состояние главного окна плагина.
// Модули читают и пишут поля объекта, чтобы не плодить десятки сеттеров.
export const runtime = {
  recordMode: 'auto',
  maxSeconds: 18.5,
  language: '',
  autoCopy: true,
  preferMetadata: true,
  cancelRequested: false,
  hotkey: 'Ctrl+Shift+Z',
  historyAllowDelete: false,
  historyHideFailed: false,
  currentPostSince: 0,
};

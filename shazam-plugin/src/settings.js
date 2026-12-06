import { CHECKPOINTS_BY_MODE } from './config.js';
import { runtime } from './state.js';

export function readSettings() {
  const values = octo.settings.get();
  const mode = String(values.record_seconds || 'auto').trim();
  runtime.recordMode = Object.prototype.hasOwnProperty.call(CHECKPOINTS_BY_MODE, mode) ? mode : 'auto';
  const checkpoints = CHECKPOINTS_BY_MODE[runtime.recordMode];
  runtime.maxSeconds = checkpoints[checkpoints.length - 1];
  runtime.language = String(values.language || '')
    .trim()
    .slice(0, 8)
    .toLowerCase();
  runtime.autoCopy = values.auto_copy !== false;
  runtime.preferMetadata = values.prefer_metadata !== false;
  runtime.historyAllowDelete = values.history_allow_delete === true;
  runtime.historyHideFailed = values.history_hide_failed === true;
}


export function menuSettings() {
  const values = octo.settings.get() || {};
  const mode = String(values.record_seconds || 'auto');
  return {
    record_seconds: ['auto', '5', '10', '20'].includes(mode) ? mode : 'auto',
    language: String(values.language || '').slice(0, 8),
    auto_copy: values.auto_copy !== false,
    prefer_metadata: values.prefer_metadata !== false,
    history_allow_delete: values.history_allow_delete === true,
    history_hide_failed: values.history_hide_failed === true,
    hotkey: String(runtime.hotkey || ''),
  };
}

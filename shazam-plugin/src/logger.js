import { LOG_PREFIX } from './config.js';

export function slog(...args) {
  try {
    const line = args
      .map((value) => (typeof value === 'string' ? value : JSON.stringify(value)))
      .join(' ');
    const ring = globalThis.__shazamLogs || (globalThis.__shazamLogs = []);
    ring.push(line);
    if (ring.length > 300) ring.splice(0, ring.length - 300);
  } catch {
    /* кольцевой буфер — только для диагностики */
  }
  try {
    octo.log(LOG_PREFIX, ...args);
  } catch {
    /* логирование не должно ломать распознавание */
  }
}

export async function withTimeout(promise, ms, fallback, label = '') {
  let timer = null;
  let timedOut = false;
  try {
    return await Promise.race([
      Promise.resolve(promise).catch((error) => {
        slog(`${label || 'async'}:rejected`, String((error && error.message) || error));
        return fallback;
      }),
      new Promise((resolve) => {
        timer = setTimeout(() => {
          timedOut = true;
          slog(`${label || 'async'}:timeout`, `${ms}ms`);
          resolve(fallback);
        }, ms);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    if (timedOut) slog(`${label || 'async'}:timeout-fallback`);
  }
}

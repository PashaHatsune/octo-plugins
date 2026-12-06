// Константы плагина и режимов распознавания.

export const OVERLAY_ID = 'shazam-recognition';
export const LOG_PREFIX = '[shazam]';
export const HISTORY_KEY = 'history';
export const HISTORY_WINDOW_ID = 'history';
export const AUTHOR_CACHE_KEY = 'authors.v1';
export const CONSENT_KEY = 'consent.v1';
export const MAX_HISTORY = 500;
export const TARGET_SAMPLE_RATE = 16000;
// octo.page.run отдаёт не больше 256 КБ JSON, а звук идёт base64 (4 символа на 3 байта):
// 96 000 отсчётов = 6 с при 16 кГц = 256 000 символов. Окно длиннее хост отклонит.
export const MAX_WINDOW_SAMPLES = 96000;
export const WINDOW_SECONDS = MAX_WINDOW_SAMPLES / TARGET_SAMPLE_RATE;
export const SHAZAM_TIMEOUT_MS = 12_000;
// Общие бюджеты: одно распознавание не должно висеть минутами и съедать
// рейт-лимиты хоста (session.fetch — 60, net.fetch — 120 вызовов в минуту).
export const TOTAL_BUDGET_MS = 110_000;
export const DIRECT_BUDGET_MS = 25_000;
export const FALLBACK_MAX_URLS = 3;
export const FALLBACK_MAX_QUERIES = 6;
// Потолок записи на случай, если плагин перестал забирать буфер: без него
// буфер в странице растёт на ~64 КБ/с бесконечно.
export const MAX_CAPTURE_SECONDS = 30;

// Отметки (секунды), на которых уходим в Shazam; окно — последние WINDOW_SECONDS с.
export const CHECKPOINTS_BY_MODE = {
  auto: [4, 9, 14, 18.5],
  '10': [4.5, 10],
  '5': [5],
  '20': [4, 9, 14, 19.5],
};

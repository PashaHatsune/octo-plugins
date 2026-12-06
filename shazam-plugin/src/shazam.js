import './shazam-api.min.js';
import { SHAZAM_TIMEOUT_MS } from './config.js';
import { slog, withTimeout } from './logger.js';

// Запрос на сервер Shazam через разрешённый мост octo.net.fetch.
globalThis.fetch = async function shazamFetch(url, options) {
  const response = await octo.net.fetch(String(url), {
    method: options && options.method ? options.method : 'GET',
    headers: options && options.headers ? options.headers : undefined,
    body: options && options.body !== undefined ? options.body : undefined,
    timeoutMs: 15_000,
  });
  if (!response.ok) {
    slog('shazamFetch:http', `status=${response.status}`, String(response.text || '').slice(0, 120));
  }
  return {
    ok: Boolean(response.ok),
    status: Number(response.status),
    url: response.url,
    text: async () => response.text,
    json: async () => JSON.parse(response.text),
  };
};

// URL поста без query и якоря: TikTok меняет ?is_from_webapp=1 при переходах,

export async function queryShazam(samples, preferredLang, deadline = Infinity) {
  const lang = preferredLang && /^[a-z]{2}$/.test(preferredLang) ? preferredLang : 'en';
  try {
    return await withTimeout(
      new self.ShazamAPI.Shazam({ language: lang }).fullRecognizeSong(samples),
      SHAZAM_TIMEOUT_MS,
      null,
      'shazamRecognize',
    );
  } catch (error) {
    slog('shazam:probe-error', String((error && error.message) || error));
    if (lang !== 'en' && Date.now() < deadline) {
      try {
        return await withTimeout(
          new self.ShazamAPI.Shazam({ language: 'en' }).fullRecognizeSong(samples),
          SHAZAM_TIMEOUT_MS,
          null,
          'shazamRecognizeFallbackEn',
        );
      } catch (innerError) {
        slog('shazam:probe-en-error', String((innerError && innerError.message) || innerError));
      }
    }
    return null;
  }
}

export function formatTrackResult(response) {
  if (!response || !response.track) return null;
  const track = response.track;
  const songSection =
    track.sections && Array.isArray(track.sections)
      ? track.sections.find((s) => s && s.type === 'SONG') || track.sections[0]
      : null;
  const metadata = songSection && Array.isArray(songSection.metadata) ? songSection.metadata : [];
  const albumItem =
    metadata.find((m) => m && /album|альбом/i.test(String(m.title || ''))) || metadata[0];
  const yearItem = metadata.find(
    (m) => m && (/released|год|выпуск|дата/i.test(String(m.title || '')) || /^\d{4}$/.test(String(m.text || ''))),
  );
  const album = albumItem && albumItem.text ? String(albumItem.text).slice(0, 80) : '';
  const year = yearItem && yearItem.text ? String(yearItem.text).slice(0, 12) : '';
  const title = String(track.title || '').slice(0, 140);
  const artist = String(track.subtitle || '').slice(0, 140);
  const line = `${artist} — ${title}${album ? ` (${album})` : ''}`;
  return {
    line,
    album,
    year,
    art: track.share && track.share.image ? track.share.image : '',
    shazamUrl: track.share && track.share.href ? track.share.href : '',
  };
}

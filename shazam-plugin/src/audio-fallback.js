import {
  FALLBACK_MAX_QUERIES,
  FALLBACK_MAX_URLS,
  TARGET_SAMPLE_RATE,
  WINDOW_SECONDS,
} from './config.js';
import { runtime } from './state.js';
import { slog, withTimeout } from './logger.js';
import { AUDIO_RESOURCES } from './page-scripts.js';
import { pageKey, postKindOf } from './post-url.js';
import {
  decodeAudioViaMediaElement,
  fetchHlsAudioBytes,
  findFirstSoundIndex,
  looksLikeTextDocument,
  prepareShazamSamples,
} from './audio.js';
import { formatTrackResult, queryShazam } from './shazam.js';

export async function collectDirectAudioUrls(extraUrls = []) {
  const page = await withTimeout(octo.page.run(AUDIO_RESOURCES), 10_000, null, 'audioResources');

  const ordered = [];
  const seen = new Set();
  const pushOrdered = (u) => {
    const str = String(u || '');
    if (!/^https:\/\//i.test(str) || seen.has(str)) return;
    if (/\.(jpg|jpeg|png|webp|gif|svg|woff2?|css|js|wasm|json)(\?|$)/i.test(str)) return;
    if (/tplv[^/]*image|photomode|image\?|\.image/i.test(str)) return;
    const looksMedia =
      /mime_type=(audio|video)|\.(mp3|m4a|aac|ogg|opus|wav|mp4|m3u8)(\?|$)|(^|\/)(audio|video)\//i.test(
        str,
      );
    if (!looksMedia) return;
    seen.add(str);
    ordered.push(str);
  };

  for (const u of extraUrls) pushOrdered(u);
  for (const u of (page && Array.isArray(page.urls) ? page.urls : [])) pushOrdered(u);

  if (typeof octo.page.getResources === 'function' && ordered.length < FALLBACK_MAX_URLS) {
    const currentKey = page && page.pageUrl ? pageKey(page.pageUrl) : '';
    // TikTok чаще всего кладёт звук внутрь MP4, а kind:'audio' такой ресурс
    // не возвращает: classifyResource() относит .mp4 к kind:'video'.
    const filters = ['audio', 'video'];
    const batches = await Promise.all(
      filters.map((kind) =>
        withTimeout(
          octo.page.getResources({ kind, limit: kind === 'video' ? 40 : 30 }),
          5000,
          [],
          `getResources_${kind}`,
        ).catch(() => []),
      ),
    );
    const fresh = [];
    for (const resources of batches) {
      for (const item of Array.isArray(resources) ? resources : []) {
        if (!item || !item.url) continue;
        const at = Number(item.timestamp) || 0;
        if (runtime.currentPostSince && at && at < runtime.currentPostSince - 2000) continue;
        const itemKey = item.pageUrl ? pageKey(item.pageUrl) : '';
        // Если ресурс явно с другой страницы /video|/photo — это предыдущий
        // или соседний ролик. Общий /foryou не отбрасываем: по нему лента и живёт.
        if (
          currentKey &&
          itemKey &&
          itemKey !== currentKey &&
          /\/(video|photo)\//.test(itemKey)
        ) {
          continue;
        }
        const size = Number(item.contentLength) || 0;
        if (size > 31 * 1024 * 1024) {
          slog('direct:skip-large', item.url.slice(0, 90), `size=${size}`);
          continue;
        }
        fresh.push(item);
      }
    }
    fresh.sort((a, b) => (Number(b.timestamp) || 0) - (Number(a.timestamp) || 0));
    for (const item of fresh) {
      if (ordered.length >= FALLBACK_MAX_URLS) break;
      pushOrdered(item.url);
    }
  }

  return { page, urls: ordered };
}

export async function recognizeFromAudioResource(
  extraUrls = [],
  lang = 'en',
  deadline = Infinity,
  collected = null,
  startSeconds = 0,
) {
  const source = collected && Array.isArray(collected.urls) ? collected : await collectDirectAudioUrls(extraUrls);
  const page = source.page;
  const ordered = source.urls.slice();

  slog('fallback:candidates', String(ordered.length));
  let decodedAnySound = false;
  let fallbackAudio = null;
  let attempts = 0;
  let queries = 0;

  for (const url of ordered) {
    if (runtime.cancelRequested || attempts >= FALLBACK_MAX_URLS) break;
    if (Date.now() > deadline || queries >= FALLBACK_MAX_QUERIES) break;
    attempts += 1;
    try {
      let rawBytes = null;
      if (/\.m3u8(\?|$)/i.test(url)) {
        rawBytes = await fetchHlsAudioBytes(url);
      } else {
        const response = await withTimeout(
          octo.session.fetch(url, {
            method: 'GET',
            responseType: 'bytes',
            timeoutMs: 20_000,
          }),
          20_000,
          null,
          'sessionFetch',
        );
        if (response && response.ok && response.bytes && response.bytes.length >= 2048) {
          rawBytes = new Uint8Array(response.bytes);
        }
      }
      if (!rawBytes || rawBytes.length < 2048 || looksLikeTextDocument(rawBytes)) continue;

      let magic = '';
      for (let i = 0; i < Math.min(12, rawBytes.length); i += 1) {
        magic += rawBytes[i].toString(16).padStart(2, '0');
      }
      slog('fallback:bytes', `url=${url.slice(0, 90)}`, `size=${rawBytes.length}`, `magic=${magic}`);

      const source = rawBytes.slice().buffer;
      const AudioCtor = window.AudioContext || window.webkitAudioContext;
      const decodeCtx = new AudioCtor();
      let audio = null;
      try {
        audio = await withTimeout(decodeCtx.decodeAudioData(source), 10_000, null, 'decodeAudioData');
      } finally {
        await decodeCtx.close().catch(() => {});
      }
      if (!audio) {
        slog('decodeAudioData:tryMediaElement');
        audio = await decodeAudioViaMediaElement(rawBytes);
      }
      if (!audio || !isFinite(audio.duration) || audio.duration <= 1) continue;

      // Рендерим до 45 секунд дорожки в честные 16000 Гц моно.
      const renderSeconds = Math.min(audio.duration, 45);
      const total = Math.max(1, Math.ceil(renderSeconds * TARGET_SAMPLE_RATE));
      const offline = new OfflineAudioContext(1, total, TARGET_SAMPLE_RATE);
      const node = offline.createBufferSource();
      node.buffer = audio;
      node.connect(offline.destination);
      node.start(0);
      const rendered = await withTimeout(offline.startRendering(), 10_000, null, 'offlineRender');
      if (!rendered) continue;

      const full = rendered.getChannelData(0);
      const soundStart = findFirstSoundIndex(full);
      if (full.length - soundStart < TARGET_SAMPLE_RATE * 2) continue;

      // Если известна позиция клика, fallback начинается от неё, а не от
      // начала файла. Окна перекрываются на 3 с: 0–6, 3–9, 6–12 и т.д.
      const windowLen = Math.round(TARGET_SAMPLE_RATE * WINDOW_SECONDS);
      const requestedStart = Math.max(0, Number(startSeconds) || 0);
      const base =
        requestedStart > 0.25
          ? Math.min(full.length - 1, Math.round(requestedStart * TARGET_SAMPLE_RATE))
          : soundStart;
      if (!fallbackAudio) {
        // Оставляем сырой 16 кГц PCM: если Shazam не найдёт трек или захват
        // плеера окажется пустым, именно этот буфер сохраняется в WAV.
        fallbackAudio = { samples: full, rate: TARGET_SAMPLE_RATE, startSample: base };
      }
      const windows = [];
      for (let q = 0; q < FALLBACK_MAX_QUERIES; q += 1) {
        const winStart = base + q * Math.round(TARGET_SAMPLE_RATE * 3);
        if (winStart >= full.length - TARGET_SAMPLE_RATE * 2) break;
        windows.push([winStart, winStart + windowLen]);
      }

      for (const [winStart, winEnd] of windows) {
        if (runtime.cancelRequested || queries >= FALLBACK_MAX_QUERIES) break;
        if (Date.now() > deadline) break;
        if (winStart >= full.length - TARGET_SAMPLE_RATE * 2) continue;
        const slice = full.subarray(winStart, Math.min(full.length, winEnd));
        const samples = prepareShazamSamples(slice);
        if (!samples) continue;
        decodedAnySound = true;

        slog('fallback:shazam-window', `offset=${(winStart / TARGET_SAMPLE_RATE).toFixed(1)}s`, `samples=${samples.length}`);
        queries += 1;
        const res = await queryShazam(samples, lang, deadline);
        const formatted = formatTrackResult(res);
        if (formatted) {
          const postUrl = (page && page.pageUrl) || '';
          const postKind = postKindOf(postUrl);
          return {
            ok: true,
            track: formatted,
            audio: fallbackAudio,
            meta: {
              author: (page && page.author) || '',
              url: postUrl,
              kind: 'audio',
              postKind,
              isLive: postKind === 'live',
            },
          };
        }
      }
    } catch (error) {
      slog('fallback:item-error', String((error && error.message) || error));
    }
  }

  const postUrl = (page && page.pageUrl) || '';
  return {
    ok: false,
    diag: decodedAnySound ? 'no-match' : 'no-audio',
    audio: fallbackAudio,
    meta: {
      author: (page && page.author) || '',
      url: postUrl,
      kind: 'audio',
      postKind: postKindOf(postUrl),
    },
  };
}

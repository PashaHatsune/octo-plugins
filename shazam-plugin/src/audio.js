import { TARGET_SAMPLE_RATE } from './config.js';
import { slog, withTimeout } from './logger.js';

export function base64ToInt16(value) {
  const binary = atob(String(value || ''));
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new Int16Array(bytes.buffer, bytes.byteOffset, Math.floor(bytes.byteLength / 2));
}

export function int16ToFloats(int16) {
  const out = new Float32Array(int16.length);
  for (let i = 0; i < int16.length; i += 1) out[i] = int16[i] / 32768;
  return out;
}

export async function resampleFloatsTo16k(floats, srcRate) {
  if (!floats || !floats.length || !srcRate || srcRate === TARGET_SAMPLE_RATE) return floats;
  const targetLen = Math.max(1, Math.round((floats.length * TARGET_SAMPLE_RATE) / srcRate));
  const offline = new OfflineAudioContext(1, targetLen, TARGET_SAMPLE_RATE);
  const buffer = offline.createBuffer(1, floats.length, srcRate);
  buffer.getChannelData(0).set(floats);
  const node = offline.createBufferSource();
  node.buffer = buffer;
  node.connect(offline.destination);
  node.start(0);
  const rendered = await withTimeout(offline.startRendering(), 8000, null, 'resample16k');
  return rendered ? rendered.getChannelData(0) : floats;
}

// Убираем DC-смещение, отбрасываем тишину и мягко усиливаем тихий фон,
// чтобы пики попадали выше фиксированного порога Shazam SignatureGenerator.
export function prepareShazamSamples(floats) {
  if (!floats || floats.length < 16000) return null; // нужно хотя бы ~1 с
  let sum = 0;
  for (let i = 0; i < floats.length; i += 1) sum += floats[i];
  const mean = sum / floats.length;

  let maxAbs = 0;
  let sumSq = 0;
  for (let i = 0; i < floats.length; i += 1) {
    const v = floats[i] - mean;
    const abs = v < 0 ? -v : v;
    if (abs > maxAbs) maxAbs = abs;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / floats.length);
  if (maxAbs < 0.001 || rms < 0.0005) return null;

  const gain = maxAbs < 0.35 ? Math.min(12, 0.7 / maxAbs) : 1;
  const samples = new Array(floats.length);
  for (let i = 0; i < floats.length; i += 1) {
    let s = (floats[i] - mean) * gain;
    if (s > 1) s = 1;
    else if (s < -1) s = -1;
    samples[i] = Math.round(s * 32767);
  }
  return samples;
}


export function floatsToInt16(floats, start = 0, maxSamples = 0) {
  if (!floats || !floats.length) return new Int16Array(0);
  const from = Math.max(0, Math.floor(Number(start) || 0));
  const limit = maxSamples > 0 ? Math.min(floats.length, from + maxSamples) : floats.length;
  const out = new Int16Array(Math.max(0, limit - from));
  for (let i = 0; i < out.length; i += 1) {
    const v = Math.max(-1, Math.min(1, floats[from + i]));
    out[i] = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
  }
  return out;
}

export function findFirstSoundIndex(floats) {
  for (let i = 0; i < floats.length; i += 1) {
    if (Math.abs(floats[i]) >= 0.003) {
      return Math.max(0, i - 1600); // небольшой отступ 0.1 с до атаки
    }
  }
  return 0;
}

export function buildWavBytes(samples, rate) {
  const safeRate = Math.max(1, Math.round(Number(rate) || TARGET_SAMPLE_RATE));
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const putText = (offset, text) => {
    for (let i = 0; i < text.length; i += 1) view.setUint8(offset + i, text.charCodeAt(i));
  };
  putText(0, 'RIFF');
  view.setUint32(4, 36 + samples.length * 2, true);
  putText(8, 'WAVE');
  putText(12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, safeRate, true);
  view.setUint32(28, safeRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  putText(36, 'data');
  view.setUint32(40, samples.length * 2, true);
  new Int16Array(bytes.buffer, 44).set(samples);
  return bytes;
}

export function concatBytes(chunks) {
  let total = 0;
  for (const c of chunks) total += c.length;
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  return merged;
}

// Некоторые аудиодорожки TikTok (`mime_type=audio_mpeg`, фрагментированные
// потоки) не декодируются AudioContext.decodeAudioData(), хотя обычный медиа-
// пайплайн Chromium их играет. Декодируем через <audio> + MediaElementSource
// и те же сэмплы отдаём в обычный offline-resample ниже.
export async function decodeAudioViaMediaElement(rawBytes) {
  const AudioCtor = window.AudioContext || window.webkitAudioContext;
  if (!AudioCtor || !window.Audio || !URL.createObjectURL) return null;
  const blob = new Blob([rawBytes.slice().buffer], { type: 'audio/mpeg' });
  const objectUrl = URL.createObjectURL(blob);
  const element = new Audio();
  element.src = objectUrl;
  element.muted = true;
  element.preload = 'auto';
  let ctx = null;
  let source = null;
  let processor = null;
  const chunks = [];
  let received = 0;
  let maxSamples = 0;
  try {
    await withTimeout(
      new Promise((resolve, reject) => {
        element.addEventListener('canplay', resolve, { once: true });
        element.addEventListener('error', () => reject(new Error('media element error')), { once: true });
      }),
      5000,
      null,
      'mediaCanPlay',
    );
    ctx = new AudioCtor();
    await ctx.resume().catch(() => {});
    maxSamples = Math.ceil(ctx.sampleRate * 45);
    source = ctx.createMediaElementSource(element);
    processor = ctx.createScriptProcessor(8192, 1, 1);
    processor.onaudioprocess = (event) => {
      const input = event.inputBuffer.getChannelData(0);
      const need = Math.min(input.length, Math.max(0, maxSamples - received));
      if (need > 0) {
        chunks.push(new Float32Array(input.subarray(0, need)));
        received += need;
      }
      if (received >= maxSamples) processor.onaudioprocess = null;
    };
    source.connect(processor);
    processor.connect(ctx.destination);
    try {
      await element.play();
    } catch (error) {
      slog('mediaElement:play-rejected', String((error && error.message) || error));
    }
    const deadline = Date.now() + 20_000;
    await withTimeout(
      new Promise((resolve) => {
        const tick = () => {
          if (received >= maxSamples || element.ended || Date.now() > deadline) resolve();
          else setTimeout(tick, 120);
        };
        tick();
      }),
      21_000,
      null,
      'mediaCapture',
    );
  } catch (error) {
    slog('mediaElement:error', String((error && error.message) || error));
    return null;
  } finally {
    try {
      element.pause();
    } catch {}
    if (source) source.disconnect();
    if (processor) {
      processor.onaudioprocess = null;
      processor.disconnect();
    }
    try {
      URL.revokeObjectURL(objectUrl);
    } catch {}
  }
  if (!ctx) return null;
  if (received < ctx.sampleRate * 2) {
    await ctx.close().catch(() => {});
    return null;
  }
  const buffer = ctx.createBuffer(1, received, ctx.sampleRate);
  const out = buffer.getChannelData(0);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  await ctx.close().catch(() => {});
  slog('mediaElement:decoded', `samples=${received}`, `rate=${ctx.sampleRate}`);
  return buffer;
}

export async function fetchHlsAudioBytes(m3u8Url, depth = 0) {
  if (depth > 2) return null; // защита от зацикливания master-плейлистов
  const res = await withTimeout(
    octo.session.fetch(m3u8Url, { method: 'GET', responseType: 'text', timeoutMs: 12_000 }),
    12_000,
    null,
    'hls.playlist',
  );
  if (!res || !res.ok || !res.text) return null;
  const lines = String(res.text)
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  // Если это master playlist — берём первый вариант потока.
  const variant = lines.find((l) => !l.startsWith('#') && /\.m3u8(\?|$)/i.test(l));
  if (variant) {
    return fetchHlsAudioBytes(new URL(variant, m3u8Url).toString(), depth + 1);
  }
  const initLine = lines.find((l) => l.startsWith('#EXT-X-MAP:'));
  const initMatch = initLine && /URI="([^"]+)"/.exec(initLine);
  const segments = lines.filter((l) => !l.startsWith('#'));
  if (!segments.length) return null;

  const picked = segments.slice(-2);
  const byteChunks = [];
  if (initMatch && initMatch[1]) {
    const initUrl = new URL(initMatch[1], m3u8Url).toString();
    const initRes = await withTimeout(
      octo.session.fetch(initUrl, { method: 'GET', responseType: 'bytes', timeoutMs: 10_000 }),
      10_000,
      null,
      'hls.init',
    );
    if (initRes && initRes.ok && initRes.bytes) byteChunks.push(new Uint8Array(initRes.bytes));
  }
  for (const seg of picked) {
    const segUrl = new URL(seg, m3u8Url).toString();
    const segRes = await withTimeout(
      octo.session.fetch(segUrl, { method: 'GET', responseType: 'bytes', timeoutMs: 12_000 }),
      12_000,
      null,
      'hls.segment',
    );
    if (segRes && segRes.ok && segRes.bytes && segRes.bytes.length) {
      byteChunks.push(new Uint8Array(segRes.bytes));
    }
  }
  return byteChunks.length ? concatBytes(byteChunks) : null;
}

export function looksLikeTextDocument(bytes) {
  if (!bytes || bytes.length < 16) return true;
  let head = '';
  for (let i = 0; i < Math.min(32, bytes.length); i += 1) {
    head += String.fromCharCode(bytes[i]);
  }
  const trimmed = head.trimStart().toLowerCase();
  return trimmed.startsWith('<!doctype') || trimmed.startsWith('<html') || trimmed.startsWith('{');
}

// Запасной путь для картинок со звуком (/photo/), cross-origin <audio>/<video> и HLS:
// скачиваем саму дорожку официальным octo.session.fetch и проверяем несколько окон
// уже декодированного файла. Бюджеты жёсткие: не больше трёх URL и шести запросов

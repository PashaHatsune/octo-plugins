import {
  CHECKPOINTS_BY_MODE,
  CONSENT_KEY,
  MAX_CAPTURE_SECONDS,
  OVERLAY_ID,
  TARGET_SAMPLE_RATE,
  TOTAL_BUDGET_MS,
  WINDOW_SECONDS,
} from './config.js';
import { runtime } from './state.js';
import { slog, withTimeout } from './logger.js';
import { CAPTURE_START, buildCaptureDumpScript, buildCapturePeekScript } from './page-scripts.js';
import { showProgress, showResult } from './overlay.js';
import { authorFromPostUrl, bestPostUrl, pageKey, postKindOf } from './post-url.js';
import { tryGetMetadata } from './metadata.js';
import { formatTrackResult, queryShazam } from './shazam.js';
import {
  base64ToInt16,
  buildWavBytes,
  floatsToInt16,
  int16ToFloats,
  prepareShazamSamples,
  resampleFloatsTo16k,
} from './audio.js';
import { recognizeFromAudioResource } from './audio-fallback.js';
import { pushHistory, recordFailure } from './history-store.js';

let busy = false;
let lastAudioSave = null;

async function ensureConsent() {
  if (await withTimeout(octo.storage.get(CONSENT_KEY), 5000, null).catch(() => null)) return true;
  const durationLabel = runtime.recordMode === '5' || runtime.recordMode === '10' ? `${runtime.recordMode} с` : `до ${Math.round(runtime.maxSeconds)} с`;
  const ok = await octo.ui.confirm({
    title: 'Распознать музыку',
    message:
      `Плагин запишет ${durationLabel} звука текущего ролика (потоково, с остановкой сразу после ответа) и отправит подпись на сервер Shazam (amp.shazam.com). ` +
      'Ни cookies, ни аккаунт, ни другие данные не передаются. Продолжить?',
    confirmText: 'Отправить',
    cancelText: 'Отмена',
  });
  if (!ok) return false;
  await withTimeout(octo.storage.set(CONSENT_KEY, true), 5000, null).catch(() => {});
  return true;
}

async function stopLiveCapture() {
  await withTimeout(
    octo.page.run(buildCapturePeekScript(0, 1, true)),
    5000,
    null,
    'captureForceStop',
  ).catch(() => null);
}

async function dumpCapturedPcm() {
  const meta = await withTimeout(
    octo.page.run(buildCaptureDumpScript(0, 1)),
    6000,
    null,
    'captureDumpMeta',
  );
  const total = Math.max(0, Number(meta && meta.total) || 0);
  if (total < TARGET_SAMPLE_RATE) return null;
  const rate = Number(meta && meta.rate) || TARGET_SAMPLE_RATE;
  const per = 12000;
  const chunks = [];
  let received = 0;
  const cap = MAX_CAPTURE_SECONDS * rate;
  for (let from = 0; from < total && received < cap; from += per) {
    const part = await withTimeout(
      octo.page.run(buildCaptureDumpScript(from, per)),
      8000,
      null,
      'captureDump',
    );
    if (!part || !part.b64) continue;
    const int16 = base64ToInt16(part.b64);
    if (!int16.length) continue;
    chunks.push(int16);
    received += int16.length;
  }
  if (!chunks.length) return null;
  const merged = new Int16Array(received);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  return { samples: merged, rate: rate, count: received };
}

async function saveCapturedAudio(meta, reason, fallbackAudio = null) {
  if (typeof octo.downloads.save !== 'function') {
    slog('audioSave:unavailable');
    return false;
  }
  let samples = null;
  let rate = TARGET_SAMPLE_RATE;
  const dump = await dumpCapturedPcm();
  if (dump && dump.count >= TARGET_SAMPLE_RATE) {
    samples = dump.samples;
    rate = dump.rate;
  } else if (fallbackAudio && fallbackAudio.samples && fallbackAudio.samples.length) {
    // Захват плеера мог не дать PCM (cross-origin/captureStream), но
    // fallback уже декодировал дорожку — сохраняем хотя бы её.
    const start = Math.max(0, Math.floor(Number(fallbackAudio.startSample) || 0));
    samples = floatsToInt16(fallbackAudio.samples, start, MAX_CAPTURE_SECONDS * TARGET_SAMPLE_RATE);
    rate = Number(fallbackAudio.rate) || TARGET_SAMPLE_RATE;
    slog('audioSave:fallback-pcm', `samples=${samples.length}`, `reason=${reason || ''}`);
  }
  if (!samples || samples.length < TARGET_SAMPLE_RATE) {
    slog('audioSave:no-pcm', `reason=${reason || ''}`);
    return false;
  }
  const token = String((meta && meta.author) || 'audio')
    .replace(/^@/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48) || 'audio';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const filename = `shazam-${token}-${stamp}.wav`;
  const wav = buildWavBytes(samples, rate);
  const result = await withTimeout(
    octo.downloads.save({
      filename,
      data: wav,
      mimeType: 'audio/wav',
      silent: true,
      saveAs: false,
    }),
    20_000,
    null,
    'downloads.save',
  );
  if (!result || !result.ok || !result.result) {
    slog('audioSave:failed', String((result && result.error) || 'unknown'));
    return false;
  }
  slog('audioSave:done', `bytes=${result.result.totalBytes || wav.length}`, `path=${result.result.path || ''}`);
  lastAudioSave = { filename, path: String(result.result.path || '') };
  return true;
}

function getCheckpointsForMode() {
  return CHECKPOINTS_BY_MODE[runtime.recordMode] || CHECKPOINTS_BY_MODE.auto;
}

export async function recognize({ forceShazam = false, saveAudio = false } = {}) {
  slog('recognize:start', `mode=${runtime.recordMode}`, `preferMetadata=${runtime.preferMetadata}`, `force=${forceShazam}`, `saveAudio=${saveAudio}`);
  if (busy) {
    await showResult(OVERLAY_ID, 'Распознавание уже идёт', 'Нажмите «Остановить распознавание» в командах, если нужно прервать', 'error');
    return;
  }
  // Флаг ставится до первого await: иначе двойной клик запустит два прохода.
  busy = true;
  runtime.cancelRequested = false;
  // Сбрасываем зависший индикатор от предыдущего прохода, чтобы новый
  // запуск не выглядел как «старый значок без прогресса».
  await octo.ui.overlay.hide(OVERLAY_ID).catch(() => null);
  let audioSaved = false;
  const startedAt = Date.now();
  const lang = runtime.language || String(navigator.language || 'en').split('-')[0] || 'en';
  let failureMeta = {};
  let captureMeta = {};

  // Весь проход, включая ранний возврат из метаданных, обязан пройти через
  // этот try/finally: иначе busy остаётся true и следующий клик получает
  // «Распознавание уже идёт», хотя никакой записи больше нет.
  try {
    // Шаг 1: Сначала проверяем метаданные (даже если звук выключен или ролик на паузе).
    if (runtime.preferMetadata && !forceShazam && !saveAudio) {
      slog('metadata:start');
      try {
        const meta = await tryGetMetadata();
        if (meta && meta.music) {
          slog('metadata:music', meta.music.slice(0, 180));
          await showResult(
            OVERLAY_ID,
            `♪ ${meta.music}`.slice(0, 200),
            meta.author ? `Из метаданных · @${meta.author}` : 'Из метаданных TikTok',
            'success',
          );
          if (runtime.autoCopy) {
            await withTimeout(octo.clipboard.write(meta.music), 5000, null).catch(() => {});
          }
          await pushHistory(meta.music, {
            author: meta.author,
            url: meta.url,
            art: meta.art,
            kind: 'metadata',
            postKind: meta.postKind,
            isLive: meta.isLive,
            source: 'meta',
          });
          return;
        }
        slog('metadata:skip', 'no-music');
      } catch (error) {
        slog('metadata:error', String((error && error.message) || error));
      }
    }

    if (!(await ensureConsent())) {
      slog('consent:denied');
      return;
    }

    // Главный путь — живой tap звука плеера через MediaElementSource.
    // Он начинается ровно с момента нажатия и не зависит от начала файла.
    // Прямое декодирование файла оставлено только как fallback ниже.
    let directAttempted = false;
    let clickTime = 0;
    let clickInfo = null;
    try {
      if (typeof octo.page.getMediaInfo === 'function') {
        const mediaInfo = await withTimeout(
          octo.page.getMediaInfo(),
          4000,
          null,
          'clickMediaInfo',
        );
        clickInfo = mediaInfo || null;
        clickTime = Number(mediaInfo && mediaInfo.video && mediaInfo.video.time) || 0;
        const clickUrl = bestPostUrl(mediaInfo && mediaInfo.url, mediaInfo && mediaInfo.videoUrl) || '';
        failureMeta = {
          author: String((mediaInfo && mediaInfo.author) || '').replace(/^@/, '') || authorFromPostUrl(clickUrl),
          url: clickUrl,
          postKind: postKindOf(clickUrl, mediaInfo && mediaInfo.isLive ? 'live' : 'video'),
          isLive: Boolean(mediaInfo && mediaInfo.isLive),
        };
      }
    } catch (error) {
      slog('click:media-info-error', String((error && error.message) || error));
    }
    slog('click:time', String(clickTime));

    await showProgress(OVERLAY_ID, '◉', 'Слушаю звук · подключаюсь к аудиопотоку', 5);
    const started = await withTimeout(
      octo.page.run(CAPTURE_START),
      10_000,
      { ok: false, diag: 'timeout', candidateUrls: [] },
      'captureStart',
    );
    slog('captureStart:done', JSON.stringify(started || null));

    let extraCandidateUrls = (started && Array.isArray(started.candidateUrls) ? started.candidateUrls : []).slice();
    const startPostUrl = bestPostUrl(started && started.pageUrl, started && started.videoUrl) || '';
    captureMeta = {
      author:
        String((started && started.author) || (clickInfo && clickInfo.author) || '').replace(
          /^@/,
          '',
        ) || authorFromPostUrl(startPostUrl),
      url: startPostUrl,
      kind: (started && started.kind) || 'video',
      postKind: postKindOf(
        startPostUrl,
        started && started.isLive ? 'live' : 'video',
      ),
      isLive: Boolean(started && started.isLive),
    };
    failureMeta = { ...captureMeta };
    let liveDiagnosedNoSound = false;
    let liveMatched = null;
    let liveNeedFallback = !(started && started.ok);

    if (started && started.ok) {
      const sampleRate = Number(started.sampleRate) || TARGET_SAMPLE_RATE;
      const startPageUrl = String(started.pageUrl || '');
      const checkpoints = getCheckpointsForMode();
      let healthChecked = false;

      for (let idx = 0; idx < checkpoints.length; idx += 1) {
        if (runtime.cancelRequested) break;
        if (Date.now() - startedAt > TOTAL_BUDGET_MS) {
          slog('budget:live-exceeded');
          break;
        }
        const targetSec = checkpoints[idx];

        // На отметке 1.5 с делаем быстрый чек здоровья потока, чтобы не ждать 10–18 с
        // на cross-origin видео/аудио, где captureStream() отдаёт сплошные нули.
        if (!healthChecked) {
          const untilHealthMs = Math.max(0, 1500 - (Date.now() - startedAt));
          if (untilHealthMs > 0) await new Promise((r) => setTimeout(r, untilHealthMs));
          if (runtime.cancelRequested) break;
          healthChecked = true;

          const health = await withTimeout(
            octo.page.run(buildCapturePeekScript(0, Math.round(sampleRate * 2), false)),
            8000,
            null,
            'captureHealth',
          );
          if (health && Array.isArray(health.candidateUrls) && health.candidateUrls.length) {
            extraCandidateUrls = [...new Set([...extraCandidateUrls, ...health.candidateUrls])];
          }
          if (
            health &&
            health.currentPageUrl &&
            startPageUrl &&
            pageKey(health.currentPageUrl) !== pageKey(startPageUrl)
          ) {
            slog('capture:navigated-away');
            if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'navigated-away');
            await stopLiveCapture();
            await showResult(OVERLAY_ID, 'Распознавание остановлено', `Вы переключились на другой пост${audioSaved && lastAudioSave ? ` · ${lastAudioSave.filename}` : ''}`, 'error');
            return;
          }
          // health === null — страница занята или скрипт не прошёл; это не повод
          // объявлять «переключились на другой пост» и останавливать запись.
          if (!health) slog('capture:health-unavailable');
          if (
            (health.totalSamples === 0 && !health.b64) ||
            (health.isCrossOrigin && !health.b64)
          ) {
            slog('capture:early-fallback', `total=${health.totalSamples}`, `crossOrigin=${health.isCrossOrigin}`, `state=${health.contextState}`);
            if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'early-fallback');
            await stopLiveCapture();
            liveNeedFallback = true;
            break;
          }
        }

        const waitMs = Math.max(0, targetSec * 1000 - (Date.now() - startedAt));
        if (waitMs > 0) {
          const progressPct = Math.min(90, Math.round(((Date.now() - startedAt) / (runtime.maxSeconds * 1000)) * 90));
          await showProgress(
            OVERLAY_ID,
            '◉',
            `Слушаю · окно ${targetSec} с из ${runtime.maxSeconds} с`,
            Math.max(10, progressPct),
          );
          await new Promise((r) => setTimeout(r, waitMs));
        }
        if (runtime.cancelRequested) break;

        const isLastCheckpoint = idx === checkpoints.length - 1;
        // Окно — последние 6 с: base64 большего окна не проходит лимит
        // octo.page.run в 256 КБ и хост молча отклоняет весь результат.
        const windowSec = WINDOW_SECONDS;
        const estimatedTotal = Math.round(targetSec * sampleRate);
        // Скользящее окно: на 9-й секунде проверяем 3–9, на 14-й 8–14,
        // на 18.5-й 12.5–18.5. Так покрываем всё время после клика и не
        // перепроверяем один и тот же кусок.
        const fromSample = Math.max(0, estimatedTotal - Math.round(windowSec * sampleRate));
        const maxWinSamples = Math.round(windowSec * sampleRate);

        const peek = await withTimeout(
          // При saveAudio последний peek не должен убивать state: после него
          // нужно выгрузить весь захваченный PCM и сохранить WAV.
          octo.page.run(buildCapturePeekScript(fromSample, maxWinSamples, isLastCheckpoint && !saveAudio)),
          10_000,
          null,
          `capturePeek_${targetSec}s`,
        );

        if (!peek) {
          if (isLastCheckpoint) liveNeedFallback = true;
          continue;
        }
        slog(
          'capture:peek',
          `${targetSec}s`,
          peek.source || '-',
          peek.diag,
          `total=${peek.totalSamples || 0}`,
          `window=${peek.windowSamples || 0}`,
          `decoded=${peek.decodedDuration || 0}`,
          `chunks=${peek.recordingChunks || 0}`,
          `max=${Number(peek.maxAbs || 0).toFixed(4)}`,
          `rms=${Number(peek.rms || 0).toFixed(5)}`,
          `live=${peek.isLive ? 1 : 0}`,
        );
        if (peek.currentPageUrl && startPageUrl && pageKey(peek.currentPageUrl) !== pageKey(startPageUrl)) {
          slog('capture:navigated-away');
          if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'navigated-away');
          await stopLiveCapture();
          await showResult(OVERLAY_ID, 'Распознавание остановлено', `Вы переключились на другой пост${audioSaved && lastAudioSave ? ` · ${lastAudioSave.filename}` : ''}`, 'error');
          return;
        }

        const peekPostUrl = bestPostUrl(peek.pageUrl, peek.videoUrl) || captureMeta.url;
        captureMeta = {
          author: peek.author || captureMeta.author || authorFromPostUrl(peekPostUrl),
          url: peekPostUrl,
          kind: peek.kind || captureMeta.kind,
          postKind: postKindOf(
            peekPostUrl,
            peek.isLive ? 'live' : captureMeta.postKind,
          ),
          isLive: Boolean(peek.isLive),
        };
        failureMeta = { ...captureMeta };
        if (Array.isArray(peek.candidateUrls) && peek.candidateUrls.length) {
          extraCandidateUrls = [...new Set([...extraCandidateUrls, ...peek.candidateUrls])];
        }

        if (!peek.b64) {
          slog('capturePeek:silent', `t=${targetSec}s`, `maxAbs=${peek.maxAbs}`);
          if (isLastCheckpoint && peek.isCrossOrigin) {
            liveNeedFallback = true;
          }
          continue;
        }

        liveDiagnosedNoSound = true; // звук реально присутствует
        await showProgress(
          OVERLAY_ID,
          '◉',
          `Проверяю в Shazam · ${targetSec} с`,
          Math.min(95, Math.round((targetSec / runtime.maxSeconds) * 95)),
        );

        const int16 = base64ToInt16(peek.b64);
        let floats = int16ToFloats(int16);
        const sr = Number(peek.sampleRate) || TARGET_SAMPLE_RATE;
        if (sr !== TARGET_SAMPLE_RATE) {
          floats = await resampleFloatsTo16k(floats, sr);
        }
        const samples = prepareShazamSamples(floats);
        if (!samples) continue;

        slog('shazam:probe', `t=${targetSec}s`, `sr=${sr}`, `samples=${samples.length}`);
        const res = await queryShazam(samples, lang);
        const formatted = formatTrackResult(res);
        if (formatted) {
          liveMatched = formatted;
          // Сначала выгружаем PCM, потом гасим захват: stopLiveCapture()
          // обнуляет состояние страницы, и после него WAV уже не собрать.
          if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'matched');
          await stopLiveCapture();
          break;
        }
      }
    }

    if (runtime.cancelRequested) {
      if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'cancelled');
      await stopLiveCapture();
      await showResult(
        OVERLAY_ID,
        'Распознавание остановлено',
        audioSaved && lastAudioSave ? lastAudioSave.filename : '',
        'error',
      );
      return;
    }

    if (liveMatched) {
      const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
      slog('track:live', liveMatched.line.slice(0, 180), `elapsed=${elapsedSec}s`);
      await showResult(
        OVERLAY_ID,
        `♪ ${liveMatched.line}`.slice(0, 200),
        `Shazam · ${elapsedSec} с${captureMeta.isLive ? ' · прямой эфир' : ''}${
          audioSaved && lastAudioSave ? ` · ${lastAudioSave.filename}` : ''
        }`,
        'success',
      );
      if (runtime.autoCopy) {
        await withTimeout(octo.clipboard.write(liveMatched.line), 5000, null, 'clipboard').catch(() => {});
      }
      await pushHistory(liveMatched.line, {
        ...captureMeta,
        art: liveMatched.art,
        shazamUrl: liveMatched.shazamUrl,
        source: 'shazam',
      });
      return;
    }

    // Если прямой поток был заблокирован/cross-origin или не дал результата (например на /photo/),
    // запускаем прямое скачивание и декодирование аудиодорожки через octo.session.fetch.
    let fallbackAudio = null;
    const blockedMuted = started && !started.ok && started.diag === 'muted' && !extraCandidateUrls.length;
    const livePost = Boolean(captureMeta.isLive || (started && started.isLive));
    // Для эфира не ждём общий 110-секундный бюджет: если живой захват не дал
    // звука, даём HLS/прямому декодированию ограниченный шанс.
    const fallbackBudget = livePost ? Math.min(TOTAL_BUDGET_MS, 45_000) : TOTAL_BUDGET_MS;
    const fallbackDeadline = startedAt + fallbackBudget;
    if (
      !directAttempted &&
      !blockedMuted &&
      Date.now() < fallbackDeadline &&
      (liveNeedFallback || !liveDiagnosedNoSound || extraCandidateUrls.length)
    ) {
      await showProgress(OVERLAY_ID, '◉', 'Анализирую аудиодорожку · прямое декодирование', 85);
      slog('fallback:start', `extraUrls=${extraCandidateUrls.length}`, `diag=${started && started.diag}`, `live=${livePost ? 1 : 0}`);
      const fb = await recognizeFromAudioResource(
        extraCandidateUrls,
        lang,
        fallbackDeadline,
        null,
        clickTime,
      );
      if (fb && fb.audio) fallbackAudio = fb.audio;
      if (fb && fb.ok && fb.track) {
        const elapsedSec = ((Date.now() - startedAt) / 1000).toFixed(1);
        const finalUrl = captureMeta.url || (fb.meta && fb.meta.url) || '';
        const finalMeta = {
          author: captureMeta.author || (fb.meta && fb.meta.author) || '',
          url: finalUrl,
          kind: (fb.meta && fb.meta.kind) || captureMeta.kind || 'audio',
          postKind: captureMeta.postKind || postKindOf(finalUrl, livePost ? 'live' : 'video'),
          isLive: livePost,
        };
        slog('track:fallback', fb.track.line.slice(0, 180), `elapsed=${elapsedSec}s`);
        if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'matched-fallback', fallbackAudio);
        await showResult(
          OVERLAY_ID,
          `♪ ${fb.track.line}`.slice(0, 200),
          `Shazam · аудиодорожка (${elapsedSec} с)${
            audioSaved && lastAudioSave ? ` · ${lastAudioSave.filename}` : ''
          }`,
          'success',
        );
        if (runtime.autoCopy) {
          await withTimeout(octo.clipboard.write(fb.track.line), 5000, null, 'clipboard').catch(() => {});
        }
        await pushHistory(fb.track.line, {
          ...finalMeta,
          art: fb.track.art,
          shazamUrl: fb.track.shazamUrl,
          source: 'shazam',
        });
        return;
      }
      // no-match означает, что звук в дорожке был: не выдаём его за «нет аудио».
      if (fb && fb.diag === 'no-match') liveDiagnosedNoSound = true;
      if (!liveDiagnosedNoSound && fb && fb.diag === 'no-audio') {
        const reason = livePost
          ? 'Эфир не отдал аудиопоток'
          : (started && started.diag === 'muted' ? 'Звук в плеере выключен (muted)' : 'Аудиопоток не обнаружен');
        // Сохранение записи не должно зависеть от того, нашёл ли Shazam трек:
        // именно в этом сценарии пользователь чаще всего и просит WAV.
        if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'no-audio', fallbackAudio);
        await recordFailure(reason, captureMeta).catch((error) => slog('recordFailure:error', String((error && error.message) || error)));
        await showResult(
          OVERLAY_ID,
          'Не удалось получить звук',
          audioSaved && lastAudioSave ? `${reason} · ${lastAudioSave.filename}` : reason,
          'error',
        );
        return;
      }
    }

    if (blockedMuted) {
      if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'muted');
      await recordFailure('Звук выключен в плеере', captureMeta).catch((error) => slog('recordFailure:error', String((error && error.message) || error)));
      await showResult(
        OVERLAY_ID,
        'Звук выключен в плеере',
        audioSaved && lastAudioSave
          ? `Включите звук для видео или используйте метаданные · ${lastAudioSave.filename}`
          : 'Включите звук для видео или используйте метаданные',
        'error',
      );
      return;
    }

    if (livePost && !liveDiagnosedNoSound) {
      if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'live-no-audio');
      await recordFailure('Эфир не отдал аудиопоток', captureMeta).catch((error) => slog('recordFailure:error', String((error && error.message) || error)));
      await showResult(
        OVERLAY_ID,
        'Не удалось получить звук из эфира',
        audioSaved && lastAudioSave
          ? `Прямой эфир не отдал аудиопоток · ${lastAudioSave.filename}`
          : 'Прямой эфир не отдал аудиопоток. Проверьте, что эфир не на паузе и звук включён, и попробуйте ещё раз.',
        'error',
      );
      return;
    }

    if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'no-match', fallbackAudio);
    await recordFailure(audioSaved ? 'Трек не найден, аудио сохранено' : 'Трек не найден', captureMeta).catch((error) => slog('recordFailure:error', String((error && error.message) || error)));
    await showResult(
      OVERLAY_ID,
      audioSaved ? 'Аудио сохранено, трек не найден' : 'Музыка не распознана',
      audioSaved && lastAudioSave
        ? `${lastAudioSave.filename} → ${lastAudioSave.path || 'папка загрузок'}`
        : (saveAudio ? 'Запись не сохранилась: нет PCM или ошибка downloads.save. Подробности в [shazam] audioSave:*' : 'Попробуйте в момент припева или отключите шум'),
      'error',
    );
  } catch (error) {
    const message = String(error && error.message ? error.message : error).slice(0, 180);
    slog('catch', message);
    if (saveAudio && !audioSaved) audioSaved = await saveCapturedAudio(captureMeta, 'error');
    await recordFailure(message, failureMeta).catch((recordError) => slog('recordFailure:error', String((recordError && recordError.message) || recordError)));
    await stopLiveCapture();
    await showResult(
      OVERLAY_ID,
      'Ошибка распознавания',
      audioSaved && lastAudioSave ? `${message} · ${lastAudioSave.filename}` : message,
      'error',
    ).catch(() => {});
  } finally {
    if (saveAudio) await stopLiveCapture().catch(() => {});
    busy = false;
    runtime.cancelRequested = false;
    slog('recognize:end');
  }
}

export async function cancelRecognition() {
  if (!busy) {
    await octo.notify('Сейчас распознавание не запущено');
    return;
  }
  runtime.cancelRequested = true;
  await stopLiveCapture();
  await octo.notify('Останавливаю распознавание…');
}

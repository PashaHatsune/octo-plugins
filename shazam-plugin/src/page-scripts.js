import { MAX_CAPTURE_SECONDS, TARGET_SAMPLE_RATE } from './config.js';

// Метаданные из видимой карточки поста (работает при mute, паузе и на /photo/):
// getMediaInfo ищет трек только рядом с активным <video>, а у фото-постов его нет.
export const EXTRACT_PAGE_META = `
function cleanText(raw) {
  return String(raw || '').replace(/\\s+/g, ' ').trim();
}
var containerSelectors = [
  '[data-e2e="recommend-list-item-container"]',
  '[data-e2e="feed-item"]',
  '[data-e2e="browse-video"]',
  'article'
];
var containers = [];
for (var c = 0; c < containerSelectors.length; c += 1) {
  var list = document.querySelectorAll(containerSelectors[c]);
  for (var i = 0; i < list.length; i += 1) containers.push(list[i]);
}
var bestContainer = document;
var bestArea = -1;
for (var j = 0; j < containers.length; j += 1) {
  var el = containers[j];
  var rect = el.getBoundingClientRect();
  var visH = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0));
  var visW = Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
  var area = visH * visW;
  if (area > bestArea) {
    bestArea = area;
    bestContainer = el;
  }
}
// Кнопки у блока музыки («Использовать этот звук») — не название трека.
function isJunkMusic(text) {
  return /^(?:use this sound|create (?:a )?(?:video|with this sound)|использ\\S+ (?:этот|этим) звук|создать)/i.test(
    text,
  );
}
function pickText(root, selectors, accept) {
  for (var s = 0; s < selectors.length; s += 1) {
    var nodes = root.querySelectorAll(selectors[s]);
    for (var k = 0; k < nodes.length; k += 1) {
      var node = nodes[k];
      if (!node || !node.isConnected) continue;
      // Иконки и ноты перед названием не нужны.
      var txt = cleanText(node.textContent).replace(/^[^\\p{L}\\p{N}]+/u, '');
      if (txt && (!accept || accept(txt))) return txt;
    }
  }
  return '';
}
function handleFrom(scope) {
  var link = scope.querySelector && scope.querySelector('a[href^="/@"]');
  var m = link && /^\\/@([^/?#]+)/.exec(link.getAttribute('href') || '');
  if (!m) return '';
  try {
    return decodeURIComponent(m[1]);
  } catch (error) {
    return m[1];
  }
}
var musicSelectors = [
  '[data-e2e="browse-music"]',
  '[data-e2e="video-music"]',
  '[data-e2e="music-title"]',
  'a[href*="/music/"]',
  '[class*="MusicText"]',
  '[class*="music-title"]'
];
var music = pickText(bestContainer, musicSelectors, function (text) { return !isJunkMusic(text); });
var pageUrl = String(document.URL || '');
var isDetailPage = /\\/(video|photo)\\/\\d+|\\/live(?:\\?|$|\\/#)/.test(pageUrl);
if (!music && isDetailPage && bestContainer !== document) {
  music = pickText(document, musicSelectors, function (text) { return !isJunkMusic(text); });
}
var authorSelectors = ['[data-e2e="video-author-uniqueid"]', '[data-e2e="browse-username"]'];
var author = pickText(bestContainer, authorSelectors);
var authorHandle = handleFrom(bestContainer);
if (!author && isDetailPage && bestContainer !== document) author = pickText(document, authorSelectors);
if (!authorHandle && isDetailPage && bestContainer !== document) authorHandle = handleFrom(document);
// Ссылка на профиль даёт точный ник; текст блока автора может быть отображаемым именем.
author = (authorHandle || author).split(' ')[0].replace(/^@/, '').replace(/[^A-Za-z0-9._]/g, '').slice(0, 60);
var postUrl = '';
if (isDetailPage) {
  postUrl = pageUrl;
} else {
  var postLink = bestContainer.querySelector && bestContainer.querySelector('a[href*="/video/"], a[href*="/photo/"]');
  if (postLink && postLink.href) postUrl = String(postLink.href);
  if (!postUrl) {
    var wrapper = bestContainer.querySelector && bestContainer.querySelector('[id^="xgwrapper-0-"]');
    if (!wrapper && bestContainer.id && /^xgwrapper-0-\\d+$/.test(bestContainer.id)) wrapper = bestContainer;
    var match = wrapper && /^xgwrapper-0-(\\d+)$/.exec(wrapper.id || '');
    if (match && author) postUrl = 'https://www.tiktok.com/@' + author + '/video/' + match[1];
  }
}
// Обложка из метаданных: постер активного видео или крупная картинка
// фото-поста. Аватарки отсекаем по размеру.
var poster = '';
var posterNode = bestContainer.querySelector
  ? bestContainer.querySelector('video[poster]')
  : null;
if (!posterNode) posterNode = document.querySelector('video[poster]');
if (posterNode) poster = String(posterNode.poster || '');
if (!poster && bestContainer.querySelectorAll) {
  var posterImages = bestContainer.querySelectorAll('img[src^="https://"]');
  for (var pi = 0; pi < posterImages.length; pi += 1) {
    var posterRect = posterImages[pi].getBoundingClientRect();
    if (posterRect.width >= 80 && posterRect.height >= 80) {
      poster = String(posterImages[pi].currentSrc || posterImages[pi].src || '');
      if (poster) break;
    }
  }
}
return {
  music: music.slice(0, 220),
  author: author,
  url: postUrl || pageUrl,
  poster: poster
};
`;


// Запуск потокового захвата аудио на странице с частотой 16 кГц (нативная частота Shazam).
export const CAPTURE_START = `
function collectMedia(root, seen) {
  var result = [];
  if (!root || typeof root.querySelectorAll !== 'function') return result;
  var bucket = seen || [];
  var direct = root.querySelectorAll('video, audio');
  for (var i = 0; i < direct.length; i += 1) {
    if (bucket.indexOf(direct[i]) < 0) {
      bucket.push(direct[i]);
      result.push(direct[i]);
    }
  }
  // TikTok иногда держит live-плеер в shadow root или same-origin iframe,
  // поэтому обходим вложенные документы всегда, а не только при пустом DOM.
  var all = root.querySelectorAll('*');
  var limit = Math.min(all.length, 2000);
  for (var j = 0; j < limit; j += 1) {
    var node = all[j];
    if (!node) continue;
    if (node.shadowRoot) {
      var nested = collectMedia(node.shadowRoot, bucket);
      for (var k = 0; k < nested.length; k += 1) result.push(nested[k]);
    }
    if (node.tagName === 'IFRAME') {
      try {
        var frameDoc = node.contentDocument;
        if (frameDoc) {
          var frameMedia = collectMedia(frameDoc, bucket);
          for (var f = 0; f < frameMedia.length; f += 1) result.push(frameMedia[f]);
        }
      } catch (error) {
        /* cross-origin iframe недоступен — пропускаем */
      }
    }
  }
  return result;
}
function getCandidateUrl(el) {
  var src = String(el.currentSrc || el.src || (el.getAttribute && el.getAttribute('src')) || '');
  if (/^https:\\/\\//i.test(src)) return src;
  var sources = el.querySelectorAll ? el.querySelectorAll('source') : [];
  for (var i = 0; i < sources.length; i += 1) {
    var sUrl = String(sources[i].src || (sources[i].getAttribute && sources[i].getAttribute('src')) || '');
    if (/^https:\\/\\//i.test(sUrl)) return sUrl;
  }
  return '';
}
var media = collectMedia(document);
// Признаки эфира: URL /live, характерные DOM-маркеры или media-элемент
// с бесконечной длительностью / MediaStream. Нужны до выбора элемента:
// иначе paused-видео эфира отбрасывалось как обычный ролик.
var pageUrlNow = String(document.URL || '');
var domLive = Boolean(document.querySelector(
  '[data-e2e="live-room"], [data-e2e="live-video"], [data-e2e="live-player"], ' +
  '[data-e2e="live-player-container"], [class*="DivLiveRoom"], [class*="LivePlayerContainer"]'
));
var mediaLive = false;
for (var mli = 0; mli < media.length; mli += 1) {
  var mdl = Number(media[mli].duration);
  var mso = media[mli].srcObject;
  if (mdl === Infinity) mediaLive = true;
  if (mso && typeof mso.getAudioTracks === 'function' && mso.getAudioTracks().length) mediaLive = true;
}
var pageIsLive = /\\/live\\/?(?:\\?|#|$)/.test(pageUrlNow) || domLive || mediaLive;
var scored = [];
var candidateUrls = [];
var seenUrls = {};
function pushUrl(u) {
  if (!u || !/^https:\\/\\//i.test(u) || seenUrls[u]) return;
  seenUrls[u] = 1;
  candidateUrls.push(u);
}
var TapCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
var canUseTap = Boolean(
  TapCtor &&
  TapCtor.prototype &&
  typeof TapCtor.prototype.createMediaElementSource === 'function'
);
var sawMuted = false;
var sawCrossOrigin = false;
// На /live/ TikTok иногда держит <video> в paused на долю секунды дольше,
// чем обычный ролик. Не отбрасываем такой элемент только из-за paused:
// иначе CAPTURE_START возвращает no-audio, хотя звук эфира уже играет.
// pageIsLive вычислен выше: URL /live, DOM-маркеры или live media.
for (var i = 0; i < media.length; i += 1) {
  var el = media[i];
  if (!el || !el.isConnected) continue;
  var rect = el.getBoundingClientRect();
  var visible = Math.max(0, Math.min(rect.bottom, window.innerHeight) - Math.max(rect.top, 0)) *
    Math.max(0, Math.min(rect.right, window.innerWidth) - Math.max(rect.left, 0));
  var style = getComputedStyle(el);
  var hidden = style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0';
  var playing = !el.paused && !el.ended;
  if (el.muted === true || Number(el.volume) === 0) {
    sawMuted = true;
    continue;
  }
  var elDuration = Number(el.duration);
  var elStream = el.srcObject;
  var elIsLive = pageIsLive || elDuration === Infinity ||
    Boolean(elStream && typeof elStream.getAudioTracks === 'function' && elStream.getAudioTracks().length);
  if (el.tagName === 'VIDEO' && !playing && !elIsLive) continue;
  if (el.tagName === 'VIDEO' && hidden && !playing && !elIsLive) continue;
  var u = getCandidateUrl(el);
  var elCross = false;
  try {
    if (u) elCross = new URL(u).origin !== location.origin && !el.crossOrigin;
  } catch (crossError) {}
  if (u && playing) pushUrl(u);
  var hasStreamApi = Boolean(
    (el.srcObject && typeof el.srcObject.getAudioTracks === 'function') ||
    typeof el.captureStream === 'function' ||
    typeof el.mozCaptureStream === 'function'
  );
  if (!hasStreamApi && !canUseTap) {
    if (u) pushUrl(u);
    continue;
  }
  // <audio> почти всегда содержит тот же трек без видеослоя; у <video> с
  // MSE/blob captureStream часто отдаёт тишину, поэтому audible <audio>
  // должен выигрывать независимо от размера видеокартинки на экране.
  var duration = elDuration;
  var finiteShort = Number.isFinite(duration) && duration > 0 && duration < 15;
  // На /live/ TikTok держит в DOM короткие зацикленные превью. Если такое
  // скрытое превью играет, старый score мог выбрать его вместо видимого
  // эфира — и в Shazam уходили одни и те же 2 секунды. Даём видимому
  // элементу и бесконечной длительности большой приоритет, а коротким
  // конечным роликам — штраф.
  var liveBoost = pageIsLive
    ? ((Number.isFinite(duration) ? (duration > 60 ? 2000000 : 0) : 4000000) +
       (!hidden && visible > 0 ? 3000000 : 0) -
       (finiteShort ? 2500000 : 0))
    : 0;
  var score = (el.tagName === 'AUDIO' ? 100000000 : 0) + (playing ? 1000000 : 0) + visible + liveBoost;
  scored.push({ el: el, score: score, playing: playing, url: u, hidden: hidden, duration: duration, crossOrigin: elCross });
}
if (pageIsLive) {
  var visibleScored = 0;
  for (var v = 0; v < scored.length; v += 1) {
    if (!scored[v].hidden) visibleScored += 1;
  }
  if (visibleScored) {
    scored = scored.filter(function (item) { return !item.hidden; });
  }
}
scored.sort(function (a, b) { return b.score - a.score; });
for (var q = 0; q < scored.length; q += 1) {
  if (scored[q].url) pushUrl(scored[q].url);
}
var chosen = null;
var stream = null;
var streamKind = 'capture';
var tapState = null;

// 1) Главный путь: MediaElementSource. Это не captureStream() и не запись
// экрана: мы снимаем уже декодированный звук самого элемента. У TikTok видео
// живёт через MSE, и captureStream() отдаёт его рваными кусками; MediaRecorder
// поверх такого потока разрывы не лечит. Tap из аудиографа идёт непрерывно.
if (canUseTap && scored.length) {
  var tapContext = globalThis.__octoAudioTapContext;
  var tapMap = globalThis.__octoMediaTaps;
  if (!tapMap) {
    tapMap = typeof WeakMap === 'function' ? new WeakMap() : null;
    globalThis.__octoMediaTaps = tapMap;
  }
  if (!tapContext || tapContext.state === 'closed') {
    try {
      tapContext = new TapCtor({ sampleRate: 16000 });
    } catch (e) {
      tapContext = new TapCtor();
    }
    globalThis.__octoAudioTapContext = tapContext;
  }
  // Если AudioContext не удалось разбудить, createMediaElementSource()
  // перенаправит звук элемента в мёртвый контекст и видео станет тихим.
  // Поэтому сначала ждём running, и только потом подключаем tap.
  if (typeof tapContext.resume === 'function') {
    try { await tapContext.resume(); } catch (e) {}
  }
  if (tapContext.state !== 'running') {
    try { tapContext.close(); } catch (e) {}
    if (globalThis.__octoAudioTapContext === tapContext) {
      globalThis.__octoAudioTapContext = null;
    }
  } else {
    tapContext.onstatechange = function () {
      if (tapContext.state === 'suspended') {
        tapContext.resume().catch(function () {});
      }
    };
  }
  function ensureTap(tapEl) {
    try {
      var tap = tapMap ? tapMap.get(tapEl) : tapEl.__octoMediaTap;
      if (!tap) {
        tap = { source: tapEl.__octoMediaTapSource || tapContext.createMediaElementSource(tapEl) };
        if (tapMap) tapMap.set(tapEl, tap);
        else tapEl.__octoMediaTap = tap;
      }
      if (!tap.audible) {
        tap.audible = tapContext.createGain();
        tap.audible.gain.value = 1;
        tap.source.connect(tap.audible);
        tap.audible.connect(tapContext.destination);
      }
      if (!tap.destination) {
        tap.destination = tapContext.createMediaStreamDestination();
        tap.source.connect(tap.destination);
      }
      var tapTracks = tap.destination.stream.getAudioTracks
        ? tap.destination.stream.getAudioTracks()
        : [];
      if (!tapTracks || !tapTracks.length) return null;
      return tap;
    } catch (tapError) {
      if (tapError && tapError.name === 'SecurityError') sawCrossOrigin = true;
      return null;
    }
  }
  if (tapContext.state === 'running') {
    for (var t = 0; t < scored.length && !chosen; t += 1) {
      // Для cross-origin сначала пробуем captureStream: MediaElementSource
      // без CORS может отдавать непрерывную тишину.
      if (scored[t].crossOrigin) continue;
      var tap = ensureTap(scored[t].el);
      if (!tap) {
        if (scored[t].url) pushUrl(scored[t].url);
        continue;
      }
      chosen = scored[t].el;
      stream = tap.destination.stream;
      streamKind = 'mediaElement';
      tapState = tap;
    }
  }
}

// 2) Запасной путь: srcObject/captureStream(), если MediaElementSource
// недоступен (например, элемент уже подключён к другому AudioContext).
if (!chosen || !stream) {
  for (var s = 0; s < scored.length && !chosen; s += 1) {
    var candidate = scored[s].el;
    try {
      var probe = null;
      if (candidate.srcObject && typeof candidate.srcObject.getAudioTracks === 'function') {
        var srcTracks = candidate.srcObject.getAudioTracks();
        if (srcTracks && srcTracks.length) {
          probe = candidate.srcObject;
          streamKind = 'srcObject';
        }
      }
      if (!probe) {
        probe = candidate.captureStream ? candidate.captureStream() : candidate.mozCaptureStream();
        streamKind = 'captureStream';
      }
      var tracks = probe && probe.getAudioTracks ? probe.getAudioTracks() : [];
      if (!tracks.length) continue;
      var track = tracks[0];
      if (track.enabled === false) { sawMuted = true; continue; }
      // Не отбрасываем по track.muted === true на старте: на MSE/LIVE трек может
      // кратковременно считаться muted до прихода первого аудиофрейма.
      chosen = candidate;
      stream = probe;
    } catch (error) {
      if (error && error.name === 'SecurityError') sawCrossOrigin = true;
      if (scored[s].url) pushUrl(scored[s].url);
    }
  }
}
// 3) Последний шанс для cross-origin: captureStream мог не дать аудиодорожку,
// но MediaElementSource иногда всё же работает (или наоборот).
if ((!chosen || !stream) && tapContext && tapContext.state === 'running') {
  for (var tc = 0; tc < scored.length && !chosen; tc += 1) {
    if (!scored[tc].crossOrigin) continue;
    var tapCross = ensureTap(scored[tc].el);
    if (!tapCross) {
      if (scored[tc].url) pushUrl(scored[tc].url);
      continue;
    }
    chosen = scored[tc].el;
    stream = tapCross.destination.stream;
    streamKind = 'mediaElement';
    tapState = tapCross;
  }
}
if (!chosen || !stream) {
  return {
    ok: false,
    diag: sawCrossOrigin ? 'cross-origin' : (sawMuted ? 'muted' : 'no-audio'),
    isLive: pageIsLive,
    pageUrl: String(document.URL || ''),
    kind: 'video',
    mediaCount: media.length,
    candidateUrls: candidateUrls.slice(0, 8)
  };
}
try {
  // Очищаем предыдущую незавершённую сессию, если она осталась.
  if (globalThis.__octoMusicCapture) {
    try {
      var prev = globalThis.__octoMusicCapture;
      if (prev.processor) { prev.processor.onaudioprocess = null; prev.processor.disconnect(); }
      if (prev.gain) prev.gain.disconnect();
      if (prev.recorder && prev.recorder.state === 'recording') {
        try { prev.recorder.stop(); } catch (e) {}
      }
      // MediaElementSource навсегда привязан к элементу. Если закрыть его
      // AudioContext или отключить source, звук ролика пропадёт. Для tap
      // оставляем контекст и source живыми, снимаем только обработку.
      if (!prev.tap) {
        if (prev.source) prev.source.disconnect();
        if (prev.context) prev.context.close().catch(function () {});
      }
    } catch (e) {}
    globalThis.__octoMusicCapture = null;
  }
  var context = tapState ? tapState.context : null;
  if (!context) {
    var AudioCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    try {
      context = new AudioCtx({ sampleRate: 16000 });
    } catch (e) {
      context = new AudioCtx();
    }
  }
  if (context.state === 'suspended' && typeof context.resume === 'function') {
    context.resume().catch(function () {});
  }
  var source = tapState ? tapState.source : context.createMediaStreamSource(stream);
  // 8192 даёт ещё меньше колбэков и меньше шансов потерять буфер на эфире.
  var processor = context.createScriptProcessor(8192, 1, 1);
  var zeroGain = context.createGain();
  zeroGain.gain.value = 0;
  var parts = [];
  var total = 0;
  var captureRate = Number(context.sampleRate) || ${TARGET_SAMPLE_RATE};
  // Потолок считается в реальных отсчётах контекста: при 48 кГц старый
  // фиксированный лимит 30*16000 обрезал эфир уже на 10-й секунде.
  var captureCap = ${MAX_CAPTURE_SECONDS} * captureRate;
  processor.onaudioprocess = function (event) {
    var input = event.inputBuffer.getChannelData(0);
    // Предохранитель: если плагин перестал забирать буфер, не копим бесконечно.
    if (total >= captureCap) return;
    var copy = new Float32Array(input.length);
    copy.set(input);
    parts.push(copy);
    total += input.length;
    if (event.outputBuffer) {
      var out = event.outputBuffer.getChannelData(0);
      if (out && out.fill) out.fill(0);
    }
  };
  source.connect(processor);
  processor.connect(zeroGain);
  zeroGain.connect(context.destination);

  // MediaRecorder держит звук континуально в кодек-пакетах, не завися от
  // регулярности onaudioprocess. Это основной путь, ScriptProcessor — fallback.
  var recorder = null;
  var recorderError = '';
  var recording = [];
  try {
    if (globalThis.MediaRecorder) {
      var mime = 'audio/webm;codecs=opus';
      if (MediaRecorder.isTypeSupported && !MediaRecorder.isTypeSupported(mime)) mime = '';
      recorder = mime ? new MediaRecorder(stream, { mimeType: mime }) : new MediaRecorder(stream);
      recorder.ondataavailable = function (event) {
        if (event && event.data && event.data.size) recording.push(event.data);
      };
      // Без timeslice: WebM-заголовок остаётся один, а requestData() отдаёт
      // накопленный поток. При start(1000) каждый следующий чанк мог не иметь
      // заголовка, и decodeAudioData() декодировал только первые секунды —
      // из-за этого эфир «зацикливался» на одном куске.
      recorder.start();
    }
  } catch (error) {
    recorder = null;
    recording = [];
    recorderError = String((error && (error.name + ': ' + error.message)) || error || 'unknown');
  }

  var currentSrc = String(chosen.currentSrc || chosen.src || '');
  var isCrossOriginUrl = false;
  if (/^https:\\/\\//i.test(currentSrc)) {
    try {
      isCrossOriginUrl = new URL(currentSrc).origin !== location.origin && !chosen.crossOrigin;
    } catch (e) {}
  }
  var rawDuration = Number(chosen.duration);
  var pageUrl = String(document.URL || '');
  var isLive = !isFinite(rawDuration) || rawDuration === Infinity || pageIsLive;
  var layer = document.querySelector('[data-e2e="browse-username"], [data-e2e="video-author-uniqueid"], [data-e2e="anchoring-description-layer"]');
  var author = layer && layer.textContent
    ? layer.textContent.replace(/\\s+/g, ' ').trim().split(' ')[0].replace(/^@/, '').replace(/[^A-Za-z0-9._]/g, '').slice(0, 60)
    : '';
  var wrapper = chosen.closest ? chosen.closest('[id^="xgwrapper-0-"]') : document.querySelector('[id^="xgwrapper-0-"]');
  var match = wrapper && /^xgwrapper-0-(\\d+)$/.exec(wrapper.id || '');
  var videoUrl = /\\/(video|photo)\\/\\d+|\\/live(?:\\?|$|\\/#)/.test(pageUrl)
    ? pageUrl
    : (match && author ? 'https://www.tiktok.com/@' + author + '/video/' + match[1] : '');

  globalThis.__octoMusicCapture = {
    context: context,
    source: source,
    processor: processor,
    gain: zeroGain,
    recorder: recorder,
    recorderError: recorderError,
    recording: recording,
    element: chosen,
    parts: parts,
    tap: tapState,
    sampleRate: Number(context.sampleRate) || 16000,
    isCrossOrigin: isCrossOriginUrl,
    candidateUrls: candidateUrls.slice(0, 8),
    kind: chosen.tagName.toLowerCase(),
    isLive: isLive,
    duration: isLive ? 0 : rawDuration,
    author: author,
    videoUrl: videoUrl,
    pageUrl: pageUrl,
    count: function () { return total; }
  };
  return {
    ok: true,
    tracks: stream.getAudioTracks().length,
    streamKind: streamKind,
    recorder: Boolean(recorder),
    recorderState: recorder ? recorder.state : 'none',
    recorderError: recorderError,
    tap: Boolean(tapState),
    captureKind: tapState
      ? (recorder ? 'mediaElement+mediaRecorder' : 'mediaElement+scriptProcessor')
      : (recorder ? 'mediaRecorder' : 'scriptProcessor'),
    sampleRate: Number(context.sampleRate) || 16000,
    isCrossOrigin: isCrossOriginUrl,
    selected: {
      tag: chosen.tagName.toLowerCase(),
      src: currentSrc.slice(0, 120),
      score: scored[s] ? scored[s].score : 0,
      hidden: scored[s] ? Boolean(scored[s].hidden) : false,
      duration: scored[s] ? Number(scored[s].duration) || 0 : 0,
      mediaCount: media.length
    },
    candidateUrls: candidateUrls.slice(0, 8),
    kind: chosen.tagName.toLowerCase(),
    isLive: isLive,
    author: author,
    pageUrl: pageUrl,
    videoUrl: videoUrl
  };
} catch (error) {
  return {
    ok: false,
    diag: 'audio-error',
    detail: String((error && (error.name + ': ' + error.message)) || error || 'unknown'),
    isLive: pageIsLive,
    pageUrl: String(document.URL || ''),
    kind: 'video',
    mediaCount: media.length,
    candidateUrls: candidateUrls.slice(0, 8)
  };
}
`;


export function buildCapturePeekScript(fromSample = 0, maxSamples = 0, stopAfter = false) {
  const safeFrom = Math.max(0, Math.floor(Number(fromSample) || 0));
  const safeMax = Math.max(0, Math.floor(Number(maxSamples) || 0));
  const safeStop = Boolean(stopAfter);
  return `
var state = globalThis.__octoMusicCapture;
if (!state) return { ok: false, b64: '', diag: 'no-capture' };
// TikTok часто ставит ролик на паузу, когда окно теряет фокус. При явном
// распознавании возвращаем выбранное медиа в игру, иначе следующие окна
// будут состоять из нулей и Shazam получит только первые секунды.
if (state.element && state.element.paused && !state.element.ended) {
  try { state.element.play().catch(function () {}); } catch (error) {}
}
var fromSample = ${safeFrom};
var requestedFrom = fromSample;
var maxSamples = ${safeMax};
var stopAfter = ${safeStop};
var total = state.count();
// На эфире окно может уехать за фактический total, если контекст стартовал
// позже клика или был приостановлен. Тогда берём последние доступные 6 с,
// а не пустой диапазон и не первый кусок MediaRecorder.
if (state.isLive && total > 0 && fromSample >= total) {
  fromSample = Math.max(0, total - (maxSamples > 0 ? maxSamples : total));
}
var endSample = maxSamples > 0 ? Math.min(total, fromSample + maxSamples) : total;
var needed = Math.max(0, endSample - fromSample);
// Для эфира ScriptProcessor часто даёт непрерывный PCM, а MediaRecorder
// может отдавать только первый декодируемый кусок. Если PCM уже покрывает
// запрошенное окно, используем его и не трогаем MediaRecorder.
var livePcm = Boolean(state.isLive && total > 0 && fromSample < total);
// ScriptProcessor мог накопить нули (tap без CORS / suspended context), пока
// MediaRecorder уже писал реальный звук. Проверяем окно и при тишине уходим
// в MediaRecorder, иначе эфир ошибочно считается «без аудио».
if (livePcm) {
  var scanEnd = Math.min(total, fromSample + (maxSamples > 0 ? maxSamples : total));
  var scanCursor = 0;
  var pcmHasSound = false;
  for (var sp = 0; sp < state.parts.length && scanCursor < scanEnd && !pcmHasSound; sp += 1) {
    var scanPart = state.parts[sp];
    var scanStartPart = scanCursor;
    var scanEndPart = scanCursor + scanPart.length;
    scanCursor = scanEndPart;
    if (scanEndPart <= fromSample) continue;
    if (scanStartPart >= scanEnd) break;
    var scanFrom = Math.max(0, fromSample - scanStartPart);
    var scanTo = Math.min(scanPart.length, scanEnd - scanStartPart);
    for (var si = scanFrom; si < scanTo; si += 1) {
      if (Math.abs(scanPart[si]) >= 0.001) { pcmHasSound = true; break; }
    }
  }
  if (!pcmHasSound) livePcm = false;
}
if (stopAfter) {
  try {
    if (state.processor) {
      state.processor.onaudioprocess = null;
      state.processor.disconnect();
    }
    if (state.gain) state.gain.disconnect();
    if (state.recorder && state.recorder.state === 'recording') {
      state.recorder.stop();
    }
    // tap-контекст и MediaElementSource не трогаем: иначе звук ролика
    // останется маршрутизированным в закрытый AudioContext и пропадёт.
    if (!state.tap) {
      if (state.source) state.source.disconnect();
      if (state.context) state.context.close().catch(function () {});
    }
  } catch (error) {}
  globalThis.__octoMusicCapture = null;
}
// MediaRecorder-ветка: декодируем уже записанные кодек-пакеты вместо
// поточного ScriptProcessor — меньше пропусков и джиттера.
// MediaRecorder.start() без timeslice не отдаёт данные сам по себе:
// первый onddataavailable появляется только после requestData()/stop().
// Поэтому просим кусок всегда, когда нужен MediaRecorder, даже если
// state.recording ещё пуст.
var recording = (state.recording || []).slice();
if (!livePcm && state.recorder) {
  try { if (state.recorder.state === 'recording') state.recorder.requestData(); } catch (error) {}
  await new Promise(function (resolve) { setTimeout(resolve, 180); });
  recording = (state.recording || []).slice();
}
if (!livePcm && recording.length && (needed > 0 || maxSamples > 0)) {
  try {
    var buffers = await Promise.all(recording.map(function (blob) {
      return blob.arrayBuffer ? blob.arrayBuffer() : new Response(blob).arrayBuffer();
    }));
    var size = 0;
    for (var q = 0; q < buffers.length; q += 1) size += buffers[q].byteLength;
    var union = new Uint8Array(size);
    var at = 0;
    for (var q2 = 0; q2 < buffers.length; q2 += 1) {
      union.set(new Uint8Array(buffers[q2]), at);
      at += buffers[q2].byteLength;
    }
    var DecodeCtx = globalThis.AudioContext || globalThis.webkitAudioContext;
    var recCtx = new DecodeCtx();
    var decoded;
    try {
      decoded = await recCtx.decodeAudioData(union.buffer);
    } finally {
      recCtx.close().catch(function () {});
    }
    var channel = decoded.getChannelData(0);
    var decRate = Number(decoded.sampleRate) || ${TARGET_SAMPLE_RATE};
    var stateRate = Number(state.sampleRate) || ${TARGET_SAMPLE_RATE};
    // ScriptProcessor и MediaRecorder идут параллельно, но при suspended
    // AudioContext (частая история у прямых эфиров) total остаётся 0, хотя
    // MediaRecorder уже пишет звук. Тогда берём хвост записи, а не пустое окно.
    var recCount = needed > 0
      ? Math.floor((needed / stateRate) * decRate)
      : Math.floor(((maxSamples > 0 ? maxSamples : channel.length) / stateRate) * decRate);
    if (recCount > channel.length) recCount = channel.length;
    var recStart = (needed > 0 && total > 0)
      ? Math.floor((fromSample / stateRate) * decRate)
      : Math.max(0, channel.length - recCount);
    var recFloats = channel.subarray(recStart, Math.min(channel.length, recStart + recCount));
    var recMax = 0;
    var recSq = 0;
    for (var r = 0; r < recFloats.length; r += 1) {
      var v = recFloats[r] < -1 ? -1 : recFloats[r] > 1 ? 1 : recFloats[r];
      if (Math.abs(v) > recMax) recMax = Math.abs(v);
      recSq += v * v;
    }
    var recPcm = new Int16Array(recFloats.length);
    for (var r2 = 0; r2 < recFloats.length; r2 += 1) {
      var v2 = recFloats[r2] < -1 ? -1 : recFloats[r2] > 1 ? 1 : recFloats[r2];
      recPcm[r2] = Math.round(v2 * 32767);
    }
    var recBytes = new Uint8Array(recPcm.buffer, recPcm.byteOffset, recPcm.length * 2);
    var recChunks = [];
    for (var rb = 0; rb < recBytes.length; rb += 8192) {
      recChunks.push(String.fromCharCode.apply(null, recBytes.subarray(rb, rb + 8192)));
    }
    var recB64 = recChunks.length ? btoa(recChunks.join('')) : '';
    return {
      ok: Boolean(recB64),
      b64: recB64,
      diag: recB64 ? 'ok' : 'no-sound',
      source: 'mediaRecorder',
      sampleRate: decRate,
      totalSamples: total,
      decodedDuration: Number(decoded.duration) || 0,
      recordingChunks: recording.length,
      windowSamples: recPcm.length,
      maxAbs: recMax,
      rms: Math.sqrt(recSq / Math.max(1, recFloats.length)),
      isCrossOrigin: Boolean(state.isCrossOrigin),
      contextState: state.context ? state.context.state : 'unknown',
      candidateUrls: state.candidateUrls || [],
      currentPageUrl: String(document.URL || ''),
      pageUrl: state.pageUrl || String(document.URL || ''),
      videoUrl: state.videoUrl || '',
      author: state.author || '',
      kind: state.kind || 'video',
      isLive: Boolean(state.isLive),
      duration: Number(state.duration) || 0
    };
  } catch (error) {
    // При ошибке декодирования fallback к сырым частям ScriptProcessor.
  }
}
var parts = state.parts;
if (!parts.length || !total || fromSample >= total) {
  return {
    ok: false,
    b64: '',
    diag: 'no-samples',
    totalSamples: total,
    sampleRate: state.sampleRate,
    isCrossOrigin: Boolean(state.isCrossOrigin),
    contextState: state.context ? state.context.state : 'unknown',
    candidateUrls: state.candidateUrls || [],
    currentPageUrl: String(document.URL || ''),
    pageUrl: state.pageUrl || String(document.URL || '')
  };
}
var pcm = new Int16Array(needed);
var cursor = 0;
var offset = 0;
var maxAbs = 0;
var sumSq = 0;
for (var p = 0; p < parts.length && offset < needed; p += 1) {
  var part = parts[p];
  var partStart = cursor;
  var partEnd = cursor + part.length;
  cursor = partEnd;
  if (partEnd <= fromSample) continue;
  if (partStart >= endSample) break;
  var sliceStart = Math.max(0, fromSample - partStart);
  var sliceEnd = Math.min(part.length, endSample - partStart);
  for (var i = sliceStart; i < sliceEnd && offset < needed; i += 1) {
    var value = part[i] < -1 ? -1 : part[i] > 1 ? 1 : part[i];
    var abs = value < 0 ? -value : value;
    if (abs > maxAbs) maxAbs = abs;
    sumSq += value * value;
    pcm[offset] = Math.round(value * 32767);
    offset += 1;
  }
}
var rms = Math.sqrt(sumSq / Math.max(1, offset));
var b64 = '';
var outRate = state.sampleRate || 16000;
if (offset > 0 && maxAbs >= 0.001 && rms >= 0.0005) {
  var windowPcm = pcm.subarray(0, offset);
  // AudioContext мог создаться с нативной частотой (44.1/48 кГц): приводим окно
  // к 16 кГц прямо на странице (WAV-обёртка + OfflineAudioContext), иначе base64
  // от окна на 48 кГц не влезет в лимит octo.page.run.
  if (outRate !== 16000) {
    try {
      function buildWav(samples, rate) {
        var bytes = new Uint8Array(44 + samples.length * 2);
        var view = new DataView(bytes.buffer);
        var put = function (off, s) {
          for (var i = 0; i < s.length; i += 1) view.setUint8(off + i, s.charCodeAt(i));
        };
        put(0, 'RIFF');
        view.setUint32(4, 36 + samples.length * 2, true);
        put(8, 'WAVE');
        put(12, 'fmt ');
        view.setUint32(16, 16, true);
        view.setUint16(20, 1, true);
        view.setUint16(22, 1, true);
        view.setUint32(24, rate, true);
        view.setUint32(28, rate * 2, true);
        view.setUint16(32, 2, true);
        view.setUint16(34, 16, true);
        put(36, 'data');
        view.setUint32(40, samples.length * 2, true);
        new Int16Array(bytes.buffer, 44).set(samples);
        return bytes.buffer;
      }
      var AudioCtor = globalThis.AudioContext || globalThis.webkitAudioContext;
      var tmpCtx = new AudioCtor();
      var decoded;
      try {
        decoded = await tmpCtx.decodeAudioData(buildWav(windowPcm, outRate));
      } finally {
        tmpCtx.close().catch(function () {});
      }
      var frames = Math.max(1, Math.ceil((offset / outRate) * 16000));
      var offline = new OfflineAudioContext(1, frames, 16000);
      var resampleSrc = offline.createBufferSource();
      resampleSrc.buffer = decoded;
      resampleSrc.connect(offline.destination);
      resampleSrc.start(0);
      var renderedWindow = await offline.startRendering();
      var channel = renderedWindow.getChannelData(0);
      var resampled = new Int16Array(channel.length);
      for (var r0 = 0; r0 < channel.length; r0 += 1) {
        var v0 = channel[r0] < -1 ? -1 : channel[r0] > 1 ? 1 : channel[r0];
        resampled[r0] = Math.round(v0 * 32767);
      }
      windowPcm = resampled;
      outRate = 16000;
    } catch (error) {
      /* остаёмся на нативной частоте: длинное окно тогда отбросит хост */
    }
  }
  var bytes = new Uint8Array(windowPcm.buffer, windowPcm.byteOffset, windowPcm.length * 2);
  var chunks = [];
  for (var b = 0; b < bytes.length; b += 8192) {
    chunks.push(String.fromCharCode.apply(null, bytes.subarray(b, b + 8192)));
  }
  b64 = btoa(chunks.join(''));
}
return {
  ok: Boolean(b64),
  b64: b64,
  diag: b64 ? 'ok' : 'no-sound',
  source: 'scriptProcessor',
  sampleRate: outRate || 16000,
  totalSamples: total,
  windowSamples: offset,
  maxAbs: maxAbs,
  rms: rms,
  isCrossOrigin: Boolean(state.isCrossOrigin),
  contextState: state.context ? state.context.state : 'unknown',
  candidateUrls: state.candidateUrls || [],
  pageUrl: state.pageUrl || String(document.URL || ''),
  currentPageUrl: String(document.URL || ''),
  videoUrl: state.videoUrl || '',
  author: state.author || '',
  kind: state.kind || 'video',
  isLive: Boolean(state.isLive),
  duration: Number(state.duration) || 0
};
`;
}


// Сбор URL аудио/видео для резервного декодирования: сначала активные элементы,
// затем самые свежие медиа-запросы из PerformanceResourceTiming.
export const AUDIO_RESOURCES = `
var urls = [];
var seen = {};
function add(value) {
  var url = String(value || '');
  if (!/^https:\\/\\//i.test(url)) return;
  if (/\\.(jpg|jpeg|png|webp|gif|svg|woff2?|css|js|wasm|json)(\\?|$)/i.test(url)) return;
  if (!seen[url]) { seen[url] = 1; urls.push(url); }
}
var media = [].slice.call(document.querySelectorAll('audio, video'));
media.sort(function (a, b) {
  var aPlay = (!a.paused && !a.ended) ? 2 : 0;
  var bPlay = (!b.paused && !b.ended) ? 2 : 0;
  var aAudio = a.tagName === 'AUDIO' ? 1 : 0;
  var bAudio = b.tagName === 'AUDIO' ? 1 : 0;
  return (bPlay + bAudio) - (aPlay + aAudio);
});
for (var i = 0; i < media.length; i += 1) {
  var el = media[i];
  if (el.muted === true || Number(el.volume) === 0) continue;
  add(el.currentSrc);
  add(el.src);
  add(el.getAttribute && el.getAttribute('src'));
  var sources = [].slice.call(el.querySelectorAll ? el.querySelectorAll('source') : []);
  for (var s = 0; s < sources.length; s += 1) {
    add(sources[s].src);
    add(sources[s].getAttribute && sources[s].getAttribute('src'));
  }
}
try {
  var entries = performance.getEntriesByType('resource') || [];
  entries = entries.slice().sort(function (a, b) { return (b.startTime || 0) - (a.startTime || 0); });
  for (var e = 0; e < entries.length; e += 1) {
    var item = entries[e];
    if (!item || !item.name) continue;
    var name = String(item.name);
    if (!/^https:\\/\\//i.test(name)) continue;
    if (/\\.(jpg|jpeg|png|webp|gif|svg|ico|woff2?|ttf|css|js|wasm|json)(\\?|$)/i.test(name)) continue;
    if (/\\/(aweme|api|passport|log|mon|slardar|mcs)\\//i.test(name)) continue;
    var size = Number(item.encodedBodySize || item.decodedBodySize || 0);
    if (size > 0 && size < 8000) continue;
    var looksLikeAudioOrStream =
      item.initiatorType === 'audio' ||
      item.initiatorType === 'media' ||
      /\\.(mp3|m4a|aac|ogg|opus|wav|mp4|m3u8)(\\?|$)/i.test(name) ||
      /(mime_type=audio|audio|music|muscdn|sf\\d+-ies-music|v\\d+m|pull-hls)/i.test(name);
    if (looksLikeAudioOrStream) add(name);
  }
} catch (err) {}
var layer = document.querySelector('[data-e2e="browse-username"], [data-e2e="video-author-uniqueid"], [data-e2e="anchoring-description-layer"]');
var author = layer && layer.textContent
  ? layer.textContent.replace(/\\s+/g, ' ').trim().split(' ')[0].replace(/^@/, '').replace(/[^A-Za-z0-9._]/g, '').slice(0, 60)
  : '';
return {
  urls: urls.slice(0, 20),
  author: author,
  pageUrl: String(document.URL || '')
};
`;


// Полная выгрузка уже захваченного PCM кусками: octo.page.run режет результат
// на 256 КБ, поэтому за раз отдаём не больше ~1.2 с звука.
export function buildCaptureDumpScript(fromSample = 0, maxSamples = 0) {
  const safeFrom = Math.max(0, Math.floor(Number(fromSample) || 0));
  const safeMax = Math.max(0, Math.floor(Number(maxSamples) || 0));
  return `
var state = globalThis.__octoMusicCapture;
if (!state) return { ok: false, total: 0, b64: '', rate: ${TARGET_SAMPLE_RATE}, from: ${safeFrom}, count: 0 };
var total = state.count();
var fromSample = ${safeFrom};
var endSample = total > 0 ? Math.min(total, fromSample + (${safeMax} > 0 ? ${safeMax} : total)) : 0;
var needed = Math.max(0, endSample - fromSample);
var pcm = new Int16Array(needed);
var cursor = 0;
var offset = 0;
var parts = state.parts;
for (var p = 0; p < parts.length && offset < needed; p += 1) {
  var part = parts[p];
  var partStart = cursor;
  var partEnd = cursor + part.length;
  cursor = partEnd;
  if (partEnd <= fromSample) continue;
  if (partStart >= endSample) break;
  var sliceStart = Math.max(0, fromSample - partStart);
  var sliceEnd = Math.min(part.length, endSample - partStart);
  for (var i = sliceStart; i < sliceEnd && offset < needed; i += 1) {
    var v = part[i] < -1 ? -1 : part[i] > 1 ? 1 : part[i];
    pcm[offset] = Math.round(v * 32767);
    offset += 1;
  }
}
var bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.length * 2);
var chunks = [];
for (var b = 0; b < bytes.length; b += 8192) {
  chunks.push(String.fromCharCode.apply(null, bytes.subarray(b, b + 8192)));
}
return { ok: offset > 0, total: total, rate: state.sampleRate || ${TARGET_SAMPLE_RATE}, from: fromSample, count: offset, b64: chunks.length ? btoa(chunks.join('')) : '' };
`;
}


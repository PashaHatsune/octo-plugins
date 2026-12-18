// Прямое скачивание текущего ролика TikTok без внешнего API.
// Octo 2.5.0+: реальные медиапотоки страницы берутся через page:network,
// загрузка — через octo.downloads.download с Referer, сессией TikTok,
// проверкой HTTP-статуса, MIME и magic bytes.

const TIKTOK_HOST = /(^|\.)tiktok\.com$/i;
// Клиент 2.5.x (`media-guard.js`) разрешает page:session/downloads на этих CDN.
const TIKTOK_CDN =
  /(^|\.)(tiktokcdn(-[a-z0-9]+)?\.com|tiktokv(-[a-z0-9]+)?\.com|tiktokw\.us|ibyteimg\.com|muscdn\.com|byteoversea\.com|ttwstatic\.com)$/i;
const REFERER = 'https://www.tiktok.com/';
const DOWNLOADED_KEY = 'downloaded.v1';
const FOLDER_KEY = 'folder.v1';
// Проверка сетевых потоков: до шести кандидатов, но батчами по три параллельно —
// последовательная проба каждого по таймауту 15 с превращала подготовку в ожидание.
const PROBE_CONCURRENCY = 3;
const TTDL_OVERLAY_ID = 'ttdl';
const BATCH_WINDOW_ID = 'batch';
// Пакетный режим специально медленный: TikTok не любит пачки запросов.
// Между роликами — 5–8 с, после каждых 10 — минутная пауза.
const BATCH_ITEM_GAP_MS = 5000;
const BATCH_ITEM_JITTER_MS = 3000;
const BATCH_BURST_SIZE = 10;
const BATCH_BURST_PAUSE_MS = 60_000;

// Octo отклоняет лишние вызовы; повторять их на следующих URL того же ролика
// нельзя — это только усиливает rate-limit. Очередь должна спокойно идти дальше.
// Тексты совпадают с host.js 2.5.x: session.fetch 60/мин, downloads 20/мин,
// page.run и getMediaInfo 120/мин, net.fetch 120/мин.
function isOctoRateLimit(message) {
  return /Слишком много (?:вызовов API|загрузок|сессионных запросов|сетевых запросов|запросов со страницы|скриптов на странице)|Слишком часто/i.test(
    String(message || ''),
  );
}

function safeLog(tag, data) {
  try {
    const result =
      data === undefined
        ? octo.log(tag)
        : octo.log(tag, typeof data === 'string' ? data : JSON.stringify(data));
    return Promise.resolve(result).catch(() => {});
  } catch {
    return Promise.resolve();
  }
}

// octo.session.fetch — 60 запросов в минуту на плагин. В пакетном режиме
// без общей очереди видео и обложки съедают лимит за сотню постов, после
// чего очередь начинает мгновенно падать. Поэтому все сессионные запросы
// идут через один последовательный канал с паузой ~1.1 с и повтором после
// окна лимита.
const SESSION_FETCH_GAP_MS = 1100;
const SESSION_RATE_WAIT_MS = 65_000;
let sessionFetchChain = Promise.resolve();
let lastSessionFetchAt = 0;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isSessionRateLimit(message) {
  return /Слишком много (?:сессионных запросов|вызовов API)|session.*rate|rate.?limit/i.test(
    String(message || ''),
  );
}

function pacedSessionFetch(url, options, immediate = false) {
  if (immediate) return octo.session.fetch(url, options);
  const run = async () => {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const waitMs = Math.max(0, SESSION_FETCH_GAP_MS - (Date.now() - lastSessionFetchAt));
      if (waitMs > 0) await sleep(waitMs);
      lastSessionFetchAt = Date.now();
      try {
        const response = await octo.session.fetch(url, options);
        const errorText = String((response && response.error) || '');
        if (errorText && isSessionRateLimit(errorText)) throw new Error(errorText);
        return response;
      } catch (error) {
        lastError = error;
        const message = String((error && error.message) || error);
        if (isSessionRateLimit(message) && attempt < 2) {
          await safeLog('[ttdl] session.fetch rate-limit wait', {
            attempt: attempt + 1,
            waitMs: SESSION_RATE_WAIT_MS,
            url: shortUrlForLog(url),
          });
          await sleep(SESSION_RATE_WAIT_MS);
          continue;
        }
        throw error;
      }
    }
    throw lastError || new Error('session.fetch failed');
  };
  const job = sessionFetchChain.then(run, run);
  sessionFetchChain = job.catch(() => {});
  return job;
}

const queue = [];
let processing = false;
let extractAudioEnabled = false;
let openFolderEnabled = false;
// Папка загрузок: Octo выдаёт непрозрачный токен (downloads.pickDirectory),
// который действует только до выгрузки плагина/перезапуска Octo. В storage
// хранится лишь имя папки для подписи в UI; сам токен — только в памяти,
// иначе после перезапуска загрузки падали бы с «папка недоступна».
let dirToken = '';
let dirName = '';
let dirChoiceSkipped = false;
let lastSavedEntryId = '';
let resourceCache = [];
let videoChangedAt = 0;
const probeCache = new Map();
let offResource = null;
let offVideoChange = null;
let offBatchWindowMessage = null;
let batchItems = [];
let batchSource = '';
let batchCollecting = false;
let batchStopCollecting = false;
let batchLimit = 0;
let currentDownloadId = '';
let batchRun = null;
const batchCoverCache = new Map();
let batchCoverChain = Promise.resolve();

function btagOf(url) {
  const raw = url.searchParams.get('btag') || '';
  if (!/^[0-9a-f]+$/i.test(raw)) return 0;
  const value = parseInt(raw, 16);
  return Number.isFinite(value) ? value : 0;
}

function isTikTokMediaUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    if (
      url.protocol !== 'https:' ||
      !(TIKTOK_HOST.test(url.hostname) || TIKTOK_CDN.test(url.hostname))
    ) {
      return false;
    }
    const mimeParam = url.searchParams.get('mime_type') || '';
    if (/^(audio|text)/i.test(mimeParam)) return false;
    if (url.searchParams.get('ply_type') === '3') return false;
    return true;
  } catch {
    return false;
  }
}

function isTikTokVideoUrl(raw) {
  if (!isTikTokMediaUrl(raw)) return false;
  try {
    const url = new URL(String(raw || ''));
    if (/ttwstatic|playback1\.mp4|static\//i.test(url.href)) return false;
    const mimeParam = url.searchParams.get('mime_type') || '';
    if (/^image/i.test(mimeParam)) return false;
    return true;
  } catch {
    return false;
  }
}

function isVideoMime(mime) {
  return /^video\//i.test(String(mime || ''));
}

// octo.downloads.download() сам проверяет статус/MIME, но сортировка экономит
// попытки: сначала прямые/стабильные CDN текущей страницы.
function candidateRank(url) {
  try {
    const parsed = new URL(String(url));
    let score = Math.floor(btagOf(parsed) / 0x10000);
    if (/^v\d+-webapp\.tiktok\.com$/i.test(parsed.hostname)) score += 3;
    if (/-webapp-prime\./i.test(parsed.hostname)) score -= 3;
    if (TIKTOK_CDN.test(parsed.hostname)) score += 1;
    if (!parsed.pathname.endsWith('/')) score += 1;
    return score;
  } catch {
    return -Infinity;
  }
}

function safeToken(raw, fallback) {
  const value = String(raw || '')
    .replace(/^@/, '')
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 60);
  return value || fallback;
}

function validHandle(raw) {
  const value = String(raw || '').trim().replace(/^@/, '');
  return /^[A-Za-z0-9._-]{1,60}$/.test(value) ? value : '';
}

function shortUrlForLog(raw) {
  try {
    const u = new URL(String(raw || ''));
    return `${u.hostname}${u.pathname.slice(0, 48)}?btag=${u.searchParams.get('btag') || '-'}&mime=${u.searchParams.get('mime_type') || '-'}`;
  } catch {
    return String(raw || '').slice(0, 90);
  }
}

// `octo.page.getMediaInfo()` в 2.5.x уже даёт `videoId`, но на всякий случай
// разбираем тот же id из url/videoUrl/xgwrapper. Не Number: id TikTok > 2^53.
function videoIdOf(media) {
  const direct = String((media && media.videoId) || '').trim();
  if (direct) return direct;
  const candidates = [
    media && media.url,
    media && media.videoUrl,
    media && media.video && media.video.currentSrc,
    ...(Array.isArray(media && media.sources) ? media.sources : []),
  ];
  for (const raw of candidates) {
    const value = String(raw || '');
    const video = /\/video\/(\d+)/i.exec(value);
    if (video) return video[1];
    const photo = /\/photo\/(\d+)/i.exec(value);
    if (photo) return photo[1];
    const wrapper = /xgwrapper-0-(\d+)/i.exec(value);
    if (wrapper) return wrapper[1];
  }
  return '';
}

async function currentPostInfo() {
  try {
    return await octo.page.run(CURRENT_POST);
  } catch (error) {
    await safeLog('[ttdl] currentPost error', error && error.message);
    return null;
  }
}

// getMediaInfo выбирает видимый <video>. На фото-посте видео нет, и хост
// отдаёт следующий предзагруженный ролик. currentPostInfo знает текущую
// статью ленты, поэтому его данные важнее «ближайшего» video.
function mergeCurrentMedia(media, current) {
  const base = media && typeof media === 'object' ? { ...media } : {};
  if (!current || current.ok !== true) return base;

  const next = { ...base, fromCurrent: true };
  if (current.kind) next.kind = current.kind;
  if (current.poster) next.poster = String(current.poster || '');
  if (Array.isArray(current.images)) next.images = current.images.slice(0, 30);
  if (current.kind === 'photo') {
    next.isPhoto = true;
    next.videoId = String(current.videoId || base.videoId || '');
    next.author = String(current.author || '');
    next.authorName = String(current.authorName || '');
    next.url = String(current.postUrl || current.pageUrl || base.url || '');
    next.videoUrl = String(current.videoUrl || current.postUrl || next.url || '');
    next.video = { ...(base.video || {}), duration: 0 };
    return next;
  }

  if (current.videoId) next.videoId = String(current.videoId);
  if (current.author) {
    next.author = String(current.author);
    next.authorName = String(current.authorName || current.author);
  }
  if (current.postUrl) next.url = String(current.postUrl);
  if (current.videoUrl) next.videoUrl = String(current.videoUrl);
  return next;
}

function buildFilename(media) {
  const author = safeToken(media.author || media.authorName, 'tiktok');
  const id = safeToken(media.videoId, 'video');
  return `${author}-${id}`;
}

function pushAddrUrls(target, addr) {
  if (!addr) return;
  if (typeof addr === 'string') {
    target.push(addr);
    return;
  }
  if (typeof addr === 'object') {
    const list = addr.UrlList || addr.urlList || addr.url_list || [];
    if (Array.isArray(list)) {
      for (const u of list) {
        if (u) target.push(String(u));
      }
    }
    if (addr.url) target.push(String(addr.url));
  }
}

// Ищем точный ролик по videoId в гидрации страницы TikTok.
function hydrationVideo(data, videoId) {
  let found = null;
  const walk = (value) => {
    if (!value || typeof value !== 'object' || found) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
        if (found) return;
      }
      return;
    }
    if (
      String(value.id || value.videoId || value.aweme_id || '') === videoId &&
      value.video &&
      (value.video.bitrateInfo || value.video.playAddr || value.video.PlayAddr || value.video.downloadAddr)
    ) {
      found = value;
      return;
    }
    for (const key of Object.keys(value)) {
      walk(value[key]);
      if (found) return;
    }
  };
  walk(data);
  return found;
}


// Гидрация поста может содержать не только video, но и imagePost. Для
// пакетного скачивания фото нужно достать оригинальные imageURL, а не
// обложки соседних карточек из сетки профиля.
function hydrationItem(data, itemId) {
  const wanted = String(itemId || '');
  if (!wanted) return null;
  let found = null;
  const walk = (value) => {
    if (!value || typeof value !== 'object' || found) return;
    if (Array.isArray(value)) {
      for (const item of value) {
        walk(item);
        if (found) return;
      }
      return;
    }
    const id = String(value.id || value.aweme_id || value.itemId || value.item_id || '');
    if (id === wanted) {
      found = value;
      return;
    }
    for (const key of Object.keys(value)) {
      walk(value[key]);
      if (found) return;
    }
  };
  walk(data);
  return found;
}

function pushImageUrls(target, value) {
  if (!value) return;
  if (typeof value === 'string') {
    target.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) pushImageUrls(target, item);
    return;
  }
  if (typeof value === 'object') {
    for (const key of ['urlList', 'url_list', 'UrlList', 'urls']) {
      if (value[key]) pushImageUrls(target, value[key]);
    }
  }
}

function collectPhotoImageUrls(value, target, depth = 0) {
  if (!value || depth > 6) return;
  if (Array.isArray(value)) {
    for (const item of value) collectPhotoImageUrls(item, target, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const key of Object.keys(value)) {
    if (/^(author|music|video|stats|poi|challenges|textExtra|contents|avatar|user)/i.test(key)) {
      continue;
    }
    const child = value[key];
    if (/urlList|url_list|UrlList|urls/i.test(key)) {
      pushImageUrls(target, child);
      continue;
    }
    if (
      /image|photo|display|origin|download|cover/i.test(key) ||
      (child && typeof child === 'object')
    ) {
      collectPhotoImageUrls(child, target, depth + 1);
    }
  }
}

async function resolvePhotoFromTikTokPage(media) {
  const id = photoIdOf(media);
  if (!id) throw new Error('Нет id фото-поста');
  const author = validHandle(media.author) || validHandle(media.authorName);
  const rawUrl = String(media.videoUrl || media.url || '');
  const pageUrl = /\/photo\/\d+/.test(rawUrl)
    ? rawUrl.split('?')[0]
    : author
      ? `https://www.tiktok.com/@${author}/photo/${encodeURIComponent(id)}`
      : `https://www.tiktok.com/photo/${encodeURIComponent(id)}`;

  await safeLog('[ttdl] session.fetch photo start', { photoId: id, pageUrl, hasAuthor: Boolean(author) });
  const fetchPage = () =>
    pacedSessionFetch(
      pageUrl,
      { method: 'GET', responseType: 'text', timeoutMs: 20_000 },
      !(media && media.batch),
    ).catch((error) => ({
      ok: false,
      error: String((error && error.message) || error),
    }));
  let response = await fetchPage();
  // Страница без @автора TikTok редиректит на /@автор/…; сессионный fetch при
  // гонке с лентой иногда падает с «Redirect was cancelled». Один повтор после
  // паузы обычно проходит, дальше всё равно работают запасные пути.
  if (
    (!response || !response.ok) &&
    /Redirect was cancelled/i.test(String((response && response.error) || ''))
  ) {
    await safeLog('[ttdl] session.fetch page redirect retry', { pageUrl });
    await sleep(900);
    response = await fetchPage();
  }
  await safeLog('[ttdl] session.fetch photo', {
    pageUrl,
    ok: Boolean(response && response.ok),
    status: Number(response && response.status) || 0,
    size: String((response && response.text) || '').length,
    error: String((response && response.error) || ''),
  });
  if (!response || !response.ok) {
    throw new Error(`Страница фото TikTok (${pageUrl}): ${(response && response.error) || `HTTP ${response ? response.status : 0}`}`);
  }

  const html = String(response.text || '');
  const match =
    /<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i.exec(html) ||
    /<script[^>]+id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) throw new Error('Гидрация фото-страницы TikTok не найдена');

  const item = hydrationItem(JSON.parse(match[1]), id);
  if (!item) throw new Error('Фото-пост с этим id в гидрации отсутствует');
  if (!media.author && item.author && item.author.uniqueId) {
    media.author = String(item.author.uniqueId);
  }
  const post = item.imagePost || item.image_post || item.imagePostInfo || item;
  const raw = [];
  collectPhotoImageUrls(post, raw);
  const images = [...new Set(raw.filter(isTikTokImageUrl))].sort(
    (a, b) => (/photomode|tos-no1a-i-photomode-no/i.test(b) ? 1 : 0) - (/photomode|tos-no1a-i-photomode-no/i.test(a) ? 1 : 0),
  );
  await safeLog('[ttdl] photo hydration', { photoId: id, images: images.length });
  if (!images.length) throw new Error('В гидрации фото-поста нет imageURL');
  media.images = images.slice(0, 30);
  media.kind = 'photo';
  media.isPhoto = true;
  return media.images;
}

async function resolveFromTikTokPage(media, extracted) {
  const rawId = videoIdOf(media);
  const id = encodeURIComponent(rawId);
  const author =
    validHandle(extracted && extracted.author) ||
    validHandle(media.author) ||
    validHandle(media.authorName);

  const extractedPage = String((extracted && extracted.pageUrl) || '');
  const mediaVideoUrl = String(media.videoUrl || '');
  let pageUrl = '';
  let authorSource = 'none';

  if (/\/@[^/]+\/video\/\d+/.test(extractedPage)) {
    pageUrl = extractedPage.split('?')[0];
    authorSource = 'dom-link';
  } else if (/\/@[^/]+\/video\/\d+/.test(mediaVideoUrl)) {
    pageUrl = mediaVideoUrl.split('?')[0];
    authorSource = 'media.videoUrl';
  } else if (author) {
    pageUrl = `https://www.tiktok.com/@${author}/video/${id}`;
    authorSource = extracted && extracted.author ? 'dom-author' : 'media-author';
  } else {
    pageUrl = `https://www.tiktok.com/video/${id}`;
  }

  await safeLog('[ttdl] session.fetch page start', {
    videoId: rawId,
    pageUrl,
    authorSource,
    hasAuthor: Boolean(author),
  });

  const fetchPage = () =>
    pacedSessionFetch(
      pageUrl,
      { method: 'GET', responseType: 'text', timeoutMs: 20_000 },
      !(media && media.batch),
    ).catch((error) => ({
      ok: false,
      error: String((error && error.message) || error),
    }));
  let response = await fetchPage();
  // Страница без @автора TikTok редиректит на /@автор/…; сессионный fetch при
  // гонке с лентой иногда падает с «Redirect was cancelled». Один повтор после
  // паузы обычно проходит, дальше всё равно работают запасные пути.
  if (
    (!response || !response.ok) &&
    /Redirect was cancelled/i.test(String((response && response.error) || ''))
  ) {
    await safeLog('[ttdl] session.fetch page redirect retry', { pageUrl });
    await sleep(900);
    response = await fetchPage();
  }

  await safeLog('[ttdl] session.fetch page', {
    pageUrl,
    ok: Boolean(response && response.ok),
    status: Number(response && response.status) || 0,
    size: String((response && response.text) || '').length,
    error: String((response && response.error) || ''),
  });

  if (!response || !response.ok) {
    const detail = (response && response.error) || `HTTP ${response ? response.status : 0}`;
    throw new Error(`Страница TikTok (${pageUrl}): ${detail}`);
  }

  const html = String(response.text || '');
  const match =
    /<script[^>]+id=["']__UNIVERSAL_DATA_FOR_REHYDRATION__["'][^>]*>([\s\S]*?)<\/script>/i.exec(
      html,
    ) ||
    /<script[^>]+id=["']SIGI_STATE["'][^>]*>([\s\S]*?)<\/script>/i.exec(html);
  if (!match) throw new Error('Гидрация страницы TikTok не найдена');

  const item = hydrationVideo(JSON.parse(match[1]), rawId);
  if (!item || !item.video) throw new Error('Ролик с этим videoId в гидрации отсутствует');

  if (!media.author && item.author && item.author.uniqueId) {
    media.author = String(item.author.uniqueId);
  }

  const video = item.video;
  const scored = [];
  for (const rate of video.bitrateInfo || video.BitrateInfo || []) {
    const play = rate.PlayAddr || rate.playAddr || {};
    const list = play.UrlList || play.urlList || play.url_list || [];
    const baseScore =
      (Number(play.Width || play.width) || 0) * (Number(play.Height || play.height) || 0) * 1e7 +
      (Number(rate.Bitrate || rate.bitrate) || 0);
    for (let i = 0; i < list.length; i += 1) {
      if (list[i]) scored.push({ url: String(list[i]), score: baseScore - i });
    }
  }
  scored.sort((a, b) => b.score - a.score);

  const candidates = scored.map((s) => s.url);
  pushAddrUrls(candidates, video.playAddr || video.PlayAddr);
  pushAddrUrls(candidates, video.downloadAddr || video.DownloadAddr);

  return [...new Set(candidates.filter(isTikTokVideoUrl))].sort(
    (a, b) => candidateRank(b) - candidateRank(a),
  );
}

// Запасной и быстрый путь без сетевых запросов: читаем данные активного
// видео прямо из карточки DOM (`#xgwrapper-0-<id>`), React-пропсов, гидрации
// и Resource Timing (если videoId не передан явно).
const EXTRACT = `
var current = String(document.URL || '');
var wanted = String((args && args.videoId) || '');
var pageMatch = /\\/video\\/(\\d+)/.exec(current);
var videoId = wanted || (pageMatch ? pageMatch[1] : '');
var wrappers = document.querySelectorAll('[id^="xgwrapper-0-"]');
for (var w = 0; w < wrappers.length && !videoId; w += 1) {
  var wm = /^xgwrapper-0-(\\d+)$/.exec(wrappers[w].id || '');
  if (wm) videoId = wm[1];
}

var candidates = [];
var author = '';
var pageUrl = '';
var source = '';

var urlAuthorMatch = /\\/@([A-Za-z0-9._-]+)\\/video\\/(\\d+)/.exec(current);
if (urlAuthorMatch && (!videoId || urlAuthorMatch[2] === videoId)) {
  author = urlAuthorMatch[1];
  pageUrl = 'https://www.tiktok.com/@' + author + '/video/' + urlAuthorMatch[2];
}

function pushAddr(addr) {
  if (!addr) return;
  if (typeof addr === 'string') {
    if (/^https:\\/\\//i.test(addr)) candidates.push(addr);
    return;
  }
  if (typeof addr === 'object') {
    var list = addr.UrlList || addr.urlList || addr.url_list || [];
    for (var i = 0; i < list.length; i += 1) {
      if (list[i] && /^https:\\/\\//i.test(String(list[i]))) {
        candidates.push(String(list[i]));
      }
    }
    if (addr.url && /^https:\\/\\//i.test(String(addr.url))) {
      candidates.push(String(addr.url));
    }
  }
}

function extractVideoObj(video) {
  if (!video || typeof video !== 'object') return false;
  var before = candidates.length;
  var rates = video.bitrateInfo || video.BitrateInfo || [];
  var scored = [];
  for (var r = 0; r < rates.length; r += 1) {
    var rate = rates[r] || {};
    var pa = rate.PlayAddr || rate.playAddr || {};
    var list = pa.UrlList || pa.urlList || pa.url_list || [];
    var score = (Number(pa.Width || pa.width) || 0) * (Number(pa.Height || pa.height) || 0) * 1e7 +
      (Number(rate.Bitrate || rate.bitrate) || 0);
    for (var li = 0; li < list.length; li += 1) {
      if (list[li] && /^https:\\/\\//i.test(String(list[li]))) {
        scored.push({ url: String(list[li]), score: score - li });
      }
    }
  }
  scored.sort(function (x, y) { return y.score - x.score; });
  for (var s = 0; s < scored.length; s += 1) candidates.push(scored[s].url);
  pushAddr(video.playAddr || video.PlayAddr);
  pushAddr(video.downloadAddr || video.DownloadAddr);
  return candidates.length > before;
}

var wrapper = videoId ? document.getElementById('xgwrapper-0-' + videoId) : null;
if (wrapper) {
  var vids = wrapper.querySelectorAll('video, video source');
  for (var vi = 0; vi < vids.length; vi += 1) {
    var src = vids[vi].currentSrc || vids[vi].src || (vids[vi].getAttribute && vids[vi].getAttribute('src')) || '';
    if (/^https:\\/\\//i.test(src)) {
      candidates.push(src);
      if (!source) source = 'dom-video';
    }
  }

  var card = wrapper;
  var steps = 0;
  while (card && card.parentElement && card.parentElement !== document.body && steps < 10) {
    var parent = card.parentElement;
    if (parent.querySelectorAll('[id^="xgwrapper-0-"]').length > 1) break;
    card = parent;
    steps += 1;
  }

  if (card) {
    if (videoId) {
      var exactLinks = card.querySelectorAll('a[href*="/video/' + videoId + '"]');
      for (var el = 0; el < exactLinks.length; el += 1) {
        var href = String(exactLinks[el].getAttribute('href') || exactLinks[el].href || '');
        var em = /\\/@([A-Za-z0-9._-]+)\\/video\\/(\\d+)/.exec(href);
        if (em && em[2] === videoId) {
          author = author || em[1];
          pageUrl = pageUrl || ('https://www.tiktok.com/@' + em[1] + '/video/' + em[2]);
          break;
        }
      }
    }
    if (!author) {
      var uniqueNode = card.querySelector('[data-e2e="video-author-uniqueid"]');
      if (uniqueNode && uniqueNode.textContent) {
        var txt = String(uniqueNode.textContent).trim().replace(/^@/, '');
        if (/^[A-Za-z0-9._-]+$/.test(txt)) author = txt;
      }
    }
    if (!author) {
      var authorLinks = card.querySelectorAll('a[href^="/@"], a[href*="tiktok.com/@"]');
      for (var al = 0; al < authorLinks.length; al += 1) {
        var ahref = String(authorLinks[al].getAttribute('href') || authorLinks[al].href || '');
        var am = /\\/@([A-Za-z0-9._-]+)/.exec(ahref);
        if (am) {
          author = am[1];
          break;
        }
      }
    }
    if (!pageUrl && author && videoId) {
      pageUrl = 'https://www.tiktok.com/@' + author + '/video/' + videoId;
    }
  }

  if (!candidates.length && videoId) {
    try {
      var roots = [];
      var probeEl = wrapper;
      for (var p = 0; p < 6 && probeEl && probeEl !== document.body; p += 1) {
        var keys = Object.keys(probeEl);
        for (var k = 0; k < keys.length; k += 1) {
          if (
            keys[k].indexOf('__reactProps$') === 0 ||
            keys[k].indexOf('__reactFiber$') === 0 ||
            keys[k].indexOf('__reactInternalInstance$') === 0
          ) {
            roots.push(probeEl[keys[k]]);
          }
        }
        probeEl = probeEl.parentElement;
      }

      var visitedSet = typeof Set === 'function' ? new Set() : null;
      var visitedArr = visitedSet ? null : [];
      var stack = [];
      for (var ri = 0; ri < roots.length; ri += 1) {
        var f = roots[ri];
        for (var hop = 0; hop < 12 && f; hop += 1) {
          if (f.memoizedProps) stack.push({ val: f.memoizedProps, depth: 0 });
          if (f.pendingProps) stack.push({ val: f.pendingProps, depth: 0 });
          if (f.memoizedState) stack.push({ val: f.memoizedState, depth: 0 });
          if (!f.memoizedProps && !f.return) stack.push({ val: f, depth: 0 });
          f = f.return;
        }
      }

      var nodes = 0;
      while (stack.length && nodes < 900 && !candidates.length) {
        var cur = stack.pop();
        var val = cur.val;
        if (!val || typeof val !== 'object') continue;
        if (val.nodeType || val === window || val === document) continue;
        if (visitedSet) {
          if (visitedSet.has(val)) continue;
          visitedSet.add(val);
        } else {
          if (visitedArr.indexOf(val) >= 0) continue;
          visitedArr.push(val);
        }
        nodes += 1;

        var objId = String(val.id || val.videoId || val.aweme_id || '');
        if (objId === videoId && val.video && extractVideoObj(val.video)) {
          source = 'react';
          if (!author && val.author && val.author.uniqueId) {
            author = String(val.author.uniqueId);
          }
          break;
        }
        if (cur.depth >= 5) continue;
        if (Array.isArray(val)) {
          for (var ai = 0; ai < val.length && ai < 30; ai += 1) {
            if (val[ai] && typeof val[ai] === 'object') {
              stack.push({ val: val[ai], depth: cur.depth + 1 });
            }
          }
        } else {
          var okeys = Object.keys(val);
          for (var ok = 0; ok < okeys.length && ok < 40; ok += 1) {
            var keyName = okeys[ok];
            if (
              keyName === 'return' ||
              keyName === 'child' ||
              keyName === 'sibling' ||
              keyName === 'stateNode' ||
              keyName === '_owner' ||
              keyName === 'ref'
            ) {
              continue;
            }
            var childVal = val[keyName];
            if (childVal && typeof childVal === 'object') {
              stack.push({ val: childVal, depth: cur.depth + 1 });
            }
          }
        }
      }
    } catch (e) {
      /* React props недоступны — продолжаем в гидрацию */
    }
  }
}

var hydration = document.getElementById('__UNIVERSAL_DATA_FOR_REHYDRATION__') ||
  document.getElementById('SIGI_STATE');
if (
  !candidates.length &&
  hydration &&
  hydration.textContent &&
  videoId &&
  (hydration.textContent.indexOf('bitrateInfo') >= 0 ||
    hydration.textContent.indexOf('playAddr') >= 0 ||
    hydration.textContent.indexOf('downloadAddr') >= 0)
) {
  try {
    var data = JSON.parse(hydration.textContent);
    var found = null;
    var harvest = function (value) {
      if (!value || typeof value !== 'object' || found) return;
      if (Array.isArray(value)) {
        for (var a = 0; a < value.length && !found; a += 1) harvest(value[a]);
        return;
      }
      if (
        String(value.id || value.videoId || value.aweme_id || '') === videoId &&
        value.video &&
        (value.video.bitrateInfo || value.video.playAddr || value.video.PlayAddr || value.video.downloadAddr)
      ) {
        found = value;
        return;
      }
      var keys = Object.keys(value);
      for (var b = 0; b < keys.length && !found; b += 1) harvest(value[keys[b]]);
    };
    harvest(data);
    if (found && found.video && extractVideoObj(found.video)) {
      source = 'hydration';
      if (!author && found.author && found.author.uniqueId) {
        author = String(found.author.uniqueId);
      }
    }
  } catch (error) {
    /* битая гидрация — пробуем Resource Timing */
  }
}

// Явно переданный videoId важен: в ленте Resource Timing может содержать
// уже подгруженный следующий ролик, а нам нужен текущий.
if (!candidates.length && !wanted) {
  var entries = performance.getEntriesByType('resource') || [];
  var timed = [];
  for (var e = 0; e < entries.length; e += 1) {
    var url = String(entries[e].name || '');
    if (!/^https:\\/\\//i.test(url)) continue;
    if (!/(^|\\.)tiktok\\.com|tiktokcdn/i.test(url)) continue;
    if (!/\\.mp4|\\/video\\//i.test(url)) continue;
    if (/ttwstatic|playback1\\.mp4|static\\//i.test(url)) continue;
    timed.push({ url: url, time: Number(entries[e].startTime) || 0 });
  }
  timed.sort(function (x, y) { return y.time - x.time; });
  for (var t = 0; t < timed.length; t += 1) candidates.push(timed[t].url);
  if (candidates.length) source = 'resourceTiming';
}

var seen = {};
var unique = [];
for (var u = 0; u < candidates.length; u += 1) {
  if (!seen[candidates[u]]) { seen[candidates[u]] = 1; unique.push(candidates[u]); }
}
return {
  urls: unique.slice(0, 8),
  author: author,
  pageUrl: pageUrl || (author && videoId ? 'https://www.tiktok.com/@' + author + '/video/' + videoId : ''),
  source: source
};
`;

const CURRENT_POST = `/* current-post */
var vw = window.innerWidth || document.documentElement.clientWidth || 0;
var vh = window.innerHeight || document.documentElement.clientHeight || 0;
var centerX = vw / 2;
var centerY = vh / 2;
function rectOf(el) {
  try {
    var r = el.getBoundingClientRect();
    var left = Math.max(0, r.left);
    var right = Math.min(vw, r.right);
    var top = Math.max(0, r.top);
    var bottom = Math.min(vh, r.bottom);
    var visibleArea = Math.max(0, right - left) * Math.max(0, bottom - top);
    return {
      left: r.left,
      top: r.top,
      right: r.right,
      bottom: r.bottom,
      width: r.width,
      height: r.height,
      visibleArea: visibleArea,
      containsCenter: centerX >= r.left && centerX <= r.right && centerY >= r.top && centerY <= r.bottom
    };
  } catch (e) {
    return { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0, visibleArea: 0, containsCenter: false };
  }
}
function hashOf(value) {
  var h = 2166136261;
  var text = String(value || '');
  for (var i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}
function cleanAuthor(value) {
  return String(value || '').replace(/^@/, '').replace(/[^A-Za-z0-9._-]+/g, '').slice(0, 60);
}
function idFrom(value) {
  var m = /(?:xgwrapper-0-)?(\\d{18,20})/.exec(String(value || ''));
  return m ? m[1] : '';
}
var articleNodes = document.querySelectorAll(
  'article[data-e2e="recommend-list-item-container"], article[id^="one-column-item-"]'
);
if (!articleNodes.length) {
  articleNodes = document.querySelectorAll('[data-e2e="browse-video"]');
}
var articles = articleNodes;
var best = null;
for (var ai = 0; ai < articles.length; ai += 1) {
  var ar = rectOf(articles[ai]);
  if (ar.visibleArea < 10000) continue;
  var score = (ar.containsCenter ? 1e12 : 0) + ar.visibleArea;
  if (!best || score > best.score) best = { el: articles[ai], rect: ar, score: score, index: ai };
}
if (!best) return { ok: false, diag: 'no-current-article', pageUrl: String(document.URL || '') };
var article = best.el;
if (article.closest) {
  var fullArticle = article.closest(
    'article[data-e2e="recommend-list-item-container"], article[id^="one-column-item-"]'
  );
  if (fullArticle) article = fullArticle;
}
var images = [];
var seenImages = {};
function addImage(value) {
  var url = String(value || '');
  if (!/^https:\\/\\//i.test(url)) return;
  if (/avatar|avt|twemoji|twstatic|static\\//i.test(url)) return;
  if (!seenImages[url]) { seenImages[url] = 1; images.push(url); }
}
var imgNodes = article.querySelectorAll('img');
for (var ii = 0; ii < imgNodes.length; ii += 1) {
  var img = imgNodes[ii];
  if (!img || !img.isConnected) continue;
  var src = String(img.currentSrc || img.src || '');
  if ((img.naturalWidth || 0) < 200 && !/photomode|photo/i.test(src)) continue;
  addImage(img.currentSrc);
  addImage(img.src);
  addImage(img.getAttribute && img.getAttribute('src'));
}
var bgNodes = article.querySelectorAll('[style*="background-image"]');
for (var bi = 0; bi < bgNodes.length; bi += 1) {
  var style = String(bgNodes[bi].getAttribute('style') || '');
  var bm = /url\\(["']?([^"')]+)["']?\\)/i.exec(style);
  if (bm) addImage(bm[1]);
}
var author = '';
var authorNodes = article.querySelectorAll(
  '[data-e2e="browse-username"], [data-e2e="video-author-uniqueid"], [data-e2e="user-title"], [data-e2e*="author"], [data-e2e*="user"]'
);
for (var an = 0; an < authorNodes.length && !author; an += 1) {
  author = cleanAuthor(authorNodes[an].textContent || '');
}
var linkNodes = article.querySelectorAll('a[href]');
var postUrl = '';
var photoId = '';
var videoId = '';
for (var li = 0; li < linkNodes.length; li += 1) {
  var href = String(linkNodes[li].getAttribute('href') || '');
  if (!author) {
    var am = /^\\/@([^/?#]+)/.exec(href);
    if (am) author = cleanAuthor(am[1]);
  }
  var pm = /\\/photo\\/(\\d+)/.exec(href);
  if (pm && !photoId) photoId = pm[1];
  var vm = /\\/video\\/(\\d+)/.exec(href);
  if (vm && !videoId) videoId = vm[1];
  if (!postUrl && (pm || vm)) {
    try { postUrl = new URL(href, location.origin).href; } catch (e) { postUrl = href; }
  }
}
var wrappers = article.querySelectorAll('[id*="xgwrapper"]');
for (var wi = 0; wi < wrappers.length && !videoId; wi += 1) {
  videoId = idFrom(wrappers[wi].id || '');
}
if (!videoId) {
  var attrNodes = article.querySelectorAll('[data-video-id], [data-item-id], [data-aweme-id]');
  for (var di = 0; di < attrNodes.length && !videoId; di += 1) {
    videoId = idFrom(attrNodes[di].getAttribute('data-video-id') || attrNodes[di].getAttribute('data-item-id') || attrNodes[di].getAttribute('data-aweme-id'));
  }
}
var video = article.querySelector('video');
var videoRect = video ? rectOf(video) : null;
var hasVisibleVideo = Boolean(videoRect && videoRect.visibleArea > 5000);
var photoSignal = Boolean(
  article.querySelector('[class*="PhotoPlayer"], [class*="DivPhoto"], [data-e2e*="photo"], [data-e2e*="Photo"]')
) || images.some(function (url) { return /photomode|photo/i.test(url); });
var kind = photoSignal && !hasVisibleVideo ? 'photo' : 'video';
var videoUrl = '';
if (kind === 'video') {
  if (postUrl) videoUrl = postUrl;
  else if (author && videoId) videoUrl = 'https://www.tiktok.com/@' + author + '/video/' + videoId;
} else {
  if (postUrl) videoUrl = postUrl;
  else if (author && photoId) videoUrl = 'https://www.tiktok.com/@' + author + '/photo/' + photoId;
}
if (!photoId && kind === 'photo') {
  photoId = 'p-' + hashOf(images[0] || author || String(Date.now()));
}
var poster = images[0] || (video && video.poster) || '';
return {
  ok: true,
  kind: kind,
  videoId: kind === 'photo' ? (photoId || videoId) : (videoId || photoId),
  author: author,
  authorName: author,
  postUrl: postUrl,
  videoUrl: videoUrl,
  images: images.slice(0, 30),
  poster: String(poster || ''),
  rect: best.rect,
  index: best.index,
  pageUrl: String(document.URL || '')
};
`;

const PHOTO_EXTRACT = `
var urls = [];
var seen = {};
function add(value) {
  var url = String(value || '');
  if (!/^https:\\/\\//i.test(url)) return;
  if (!seen[url]) { seen[url] = 1; urls.push(url); }
}
var imgs = document.querySelectorAll('img');
for (var i = 0; i < imgs.length; i += 1) {
  var img = imgs[i];
  if (!img || !img.isConnected) continue;
  if ((img.naturalWidth || 0) < 200 || (img.naturalHeight || 0) < 200) continue;
  add(img.currentSrc);
  add(img.src);
  add(img.getAttribute && img.getAttribute('src'));
}
return urls.slice(0, 30);
`;

const BATCH_COLLECT_STEP = `/* batch-collect */
var path = String(location.pathname || '');
var isProfile = /^\\/@[^/]+/.test(path) || /\\/(favorites|collection)(\\/|$)/i.test(path);
if (!isProfile) {
  return { ok: false, diag: 'not-profile', pageUrl: String(location.href || ''), items: [], atBottom: false, source: '' };
}
var source = /\\/collection(\\/|$)/i.test(path)
  ? 'Коллекция'
  : /\\/favorites(\\/|$)/i.test(path)
    ? 'Избранное'
    : 'Лайкнутые';
var items = [];
var seen = {};
function add(id, kind, url, cover, author, desc) {
  var key = String(id || '');
  if (!/^\\d{15,22}$/.test(key) || seen[key]) return;
  seen[key] = 1;
  items.push({
    id: key,
    kind: kind === 'photo' ? 'photo' : 'video',
    url: String(url || ''),
    cover: String(cover || ''),
    author: String(author || '').replace(/^@/, '').slice(0, 60),
    desc: String(desc || '').replace(/\\s+/g, ' ').trim().slice(0, 120)
  });
}
function coverOf(node) {
  if (!node) return '';
  var found = '';
  function add(value) {
    if (found) return;
    var src = String(value || '').trim();
    if (!src) return;
    if (src.indexOf('//') === 0) src = 'https:' + src;
    if (!/^https:\\/\\//i.test(src)) return;
    if (/avatar|avt|twemoji|twstatic|static\\//i.test(src)) return;
    if (/^data:|^blob:/i.test(src)) return;
    found = src;
  }
  function fromImage(img) {
    if (!img) return;
    add(img.currentSrc);
    add(img.src);
    add(img.getAttribute && img.getAttribute('src'));
    add(img.getAttribute && img.getAttribute('data-src'));
    add(img.getAttribute && img.getAttribute('data-original'));
    add(img.getAttribute && img.getAttribute('data-lazy-src'));
    add(img.getAttribute && img.getAttribute('data-lazy'));
    var srcset = String((img.getAttribute && (img.getAttribute('srcset') || img.getAttribute('data-srcset'))) || '');
    if (srcset) {
      var parts = srcset.split(',');
      for (var si = 0; si < parts.length && !found; si += 1) {
        add(String(parts[si] || '').trim().split(/\s+/)[0]);
      }
    }
    var style = '';
    try { style = getComputedStyle(img).backgroundImage || ''; } catch (e) { style = ''; }
    var bm = /url\\(["']?([^"')]+)["']?\\)/i.exec(style);
    if (bm) add(bm[1]);
  }
  fromImage(node);
  var imgs = node.querySelectorAll ? node.querySelectorAll('img') : [];
  for (var i = 0; i < imgs.length && !found; i += 1) fromImage(imgs[i]);
  if (!found && node.querySelectorAll) {
    var bgNodes = node.querySelectorAll('[style*="background-image"]');
    for (var b = 0; b < bgNodes.length && !found; b += 1) {
      var style2 = String(bgNodes[b].getAttribute('style') || '');
      var bm2 = /url\\(["']?([^"')]+)["']?\\)/i.exec(style2);
      if (bm2) add(bm2[1]);
    }
  }
  return found;
}
var anchors = document.querySelectorAll('a[href*="/video/"], a[href*="/photo/"]');
for (var i = 0; i < anchors.length; i += 1) {
  var anchor = anchors[i];
  var href = String(anchor.getAttribute('href') || '');
  var match = /\\/(video|photo)\\/(\\d{15,22})/i.exec(href);
  if (!match) continue;
  var kind = match[1].toLowerCase() === 'photo' ? 'photo' : 'video';
  var card = null;
  try {
    card = anchor.closest('[data-e2e="user-post-item"], [data-e2e="user-post-item-list"], [data-e2e*="post-item"], article, li') || anchor.parentElement;
  } catch (e) {
    card = anchor.parentElement;
  }
  var author = '';
  var am = /\\/@([^/?#]+)/.exec(href);
  if (am) author = am[1];
  var desc = '';
  if (card) {
    var text = String(card.innerText || card.textContent || '').trim();
    if (text.length > 160) text = text.slice(0, 160);
    desc = text;
  }
  var absolute = href;
  try { absolute = new URL(href, location.origin).href; } catch (e) { absolute = href; }
  add(match[2], kind, absolute, coverOf(card || anchor), author, desc);
}
var wrappers = document.querySelectorAll('[id^="xgwrapper-0-"]');
for (var w = 0; w < wrappers.length; w += 1) {
  var wm = /xgwrapper-0-(\\d{15,22})/.exec(wrappers[w].id || '');
  if (!wm || seen[wm[1]]) continue;
  var wrapperCard = null;
  try {
    wrapperCard = wrappers[w].closest('[data-e2e="user-post-item"], [data-e2e*="post-item"], article, li') || wrappers[w].parentElement;
  } catch (e) {
    wrapperCard = wrappers[w].parentElement;
  }
  add(wm[1], 'video', '', coverOf(wrapperCard), '', wrapperCard ? String(wrapperCard.innerText || '').slice(0, 120) : '');
}
var before = Number(window.scrollY) || 0;
var doc = document.scrollingElement || document.documentElement;
try { window.scrollTo(0, doc.scrollHeight); } catch (e) {}
var moved = (Number(window.scrollY) || 0) > before + 2;
var scroller = null;
if (!moved) {
  var nodes = document.querySelectorAll('div, main, section');
  for (var n = 0; n < nodes.length; n += 1) {
    var el = nodes[n];
    var style = null;
    try { style = getComputedStyle(el); } catch (e) { style = null; }
    if (!style || !/auto|scroll/i.test(String(style.overflowY || ''))) continue;
    if (el.scrollHeight <= el.clientHeight + 100) continue;
    if (!scroller || el.scrollHeight > scroller.scrollHeight) scroller = el;
  }
  if (scroller) {
    try { scroller.scrollTop = scroller.scrollHeight; } catch (e) {}
  }
}
var view = scroller || doc;
var atBottom = view
  ? (Number(view.scrollTop) + Number(view.clientHeight) >= Number(view.scrollHeight) - 12)
  : false;
return {
  ok: true,
  source: source,
  pageUrl: String(location.href || ''),
  items: items,
  atBottom: atBottom,
  scrollTop: view ? Number(view.scrollTop) || 0 : 0,
  scrollHeight: view ? Number(view.scrollHeight) || 0 : 0,
  clientHeight: view ? Number(view.clientHeight) || 0 : 0
};
`;

function isPhotoPost(media) {
  if (media && (media.kind === 'photo' || media.isPhoto === true)) return true;
  return (
    /\/photo\/\d+/.test(String((media && media.url) || '')) ||
    /\/photo\/\d+/.test(String((media && media.videoUrl) || ''))
  );
}

function photoIdOf(media) {
  const match =
    /\/photo\/(\d+)/.exec(String((media && media.url) || '')) ||
    /\/photo\/(\d+)/.exec(String((media && media.videoUrl) || ''));
  if (match) return match[1];
  if (media && (media.kind === 'photo' || media.isPhoto === true) && media.videoId) {
    return String(media.videoId);
  }
  return videoIdOf(media);
}

function isTikTokImageUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    if (!isTikTokMediaUrl(url.href)) return false;
    if (/avt|avatar|cropcenter|twemoji|twstatic|static\//i.test(url.href)) return false;
    return true;
  } catch {
    return false;
  }
}

function buildImageFilename(media, index, total) {
  const author = safeToken(media.author || media.authorName, 'tiktok');
  const id = safeToken(photoIdOf(media), 'photo');
  const suffix = total > 1 ? `-${index + 1}` : '';
  return `${author}-${id}${suffix}`;
}

async function collectImageCandidates(media) {
  const photoPost = media && (media.kind === 'photo' || media.isPhoto === true || isPhotoPost(media));
  if (photoPost && media.fromCurrent !== true) {
    const existing = Array.isArray(media.images) ? media.images.filter(isTikTokImageUrl) : [];
    // В пакетном режиме media.images содержит только обложку карточки.
    // Полный набор картинок поста добираем из гидрации /photo/<id>.
    if (existing.length < 2) {
      try {
        await resolvePhotoFromTikTokPage(media);
      } catch (error) {
        await safeLog('[ttdl] photo resolve error', error && error.message);
      }
    }
  }
  const scoped = Array.isArray(media && media.images)
    ? media.images.filter((url) => isTikTokImageUrl(url))
    : [];
  if (scoped.length) {
    const unique = [...new Set(scoped)];
    await safeLog('[ttdl] photo candidates', {
      photoId: photoIdOf(media),
      source: 'current-article',
      total: unique.length,
    });
    return unique.slice(0, 20);
  }

  // Если текущая статья или пакетный пост уже известны, глобальный поиск
  // по документу притащит картинки следующего поста/сетки. Лучше ничего
  // не скачать, чем чужое.
  if (media && (media.fromCurrent === true || media.batch === true)) {
    await safeLog('[ttdl] photo candidates', {
      photoId: photoIdOf(media),
      source: media.batch ? 'batch-empty' : 'current-article-empty',
      total: 0,
    });
    return [];
  }

  const fromDom = await octo.page.run(PHOTO_EXTRACT).catch(() => []);
  let resources = [];
  try {
    resources = await octo.page.getResources({ kind: 'image', limit: 100 });
  } catch (error) {
    await safeLog('[ttdl] getResources(image) error', error.message);
  }

  const seen = new Set();
  const urls = [];
  const add = (raw) => {
    const value = String(raw || '');
    if (!isTikTokImageUrl(value) || seen.has(value)) return;
    seen.add(value);
    urls.push(value);
  };

  for (const url of Array.isArray(fromDom) ? fromDom : []) add(url);
  for (const item of Array.isArray(resources) ? resources : []) {
    if (
      item &&
      /^image\//i.test(item.mimeType || '') &&
      [200, 206].includes(Number(item.status))
    ) {
      add(item.url);
    }
  }

  // Предпочитаем оригинальные фото-посты, а не мелкие crop/avatar.
  urls.sort((a, b) => {
    const photomodeA = /photomode-image|tos-no1a-i-photomode-no/i.test(a) ? 1 : 0;
    const photomodeB = /photomode-image|tos-no1a-i-photomode-no/i.test(b) ? 1 : 0;
    return photomodeB - photomodeA;
  });

  await safeLog('[ttdl] photo candidates', {
    photoId: photoIdOf(media),
    source: 'legacy-global',
    domCount: Array.isArray(fromDom) ? fromDom.length : 0,
    resourceCount: Array.isArray(resources) ? resources.length : 0,
    total: urls.length,
  });

  return urls.slice(0, 20);
}


// Если CDN отдал первые мегабайты и замолчал, не ждём 300 секунд:
// 30 секунд без роста receivedBytes — отменяем и пробуем следующий URL.
function startDownloadWatchdog(activeId) {
  let lastBytes = -1;
  let lastAt = Date.now();
  let stopped = false;
  let stalled = false;
  const timer = setInterval(async () => {
    if (stopped || stalled || !activeId) return;
    if (Date.now() - lastAt < 30_000) return;
    stalled = true;
    await safeLog('[ttdl] downloads.stall', {
      activeId,
      lastBytes,
      waitedMs: Date.now() - lastAt,
    });
    if (typeof octo.downloads.cancel === 'function') {
      await octo.downloads.cancel(activeId).catch(() => {});
    }
  }, 8000);
  if (timer && typeof timer.unref === 'function') timer.unref();
  return {
    tick(entry) {
      const bytes = Number(entry && entry.receivedBytes) || 0;
      if (bytes > lastBytes) {
        lastBytes = bytes;
        lastAt = Date.now();
      }
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
    get stalled() {
      return stalled;
    },
  };
}

async function downloadPhoto(media, overlayId, remaining) {
  await ensureDirToken();
  const candidates = await collectImageCandidates(media);
  if (!candidates.length) {
    await octo.clipboard.write(media.videoUrl || media.url).catch(() => {});
    throw new Error('Картинки не найдены ни в DOM, ни в сетевом буфере; ссылка скопирована');
  }

  const saved = [];
  let lastError = '';
  for (let index = 0; index < candidates.length; index += 1) {
    const url = candidates[index];
    const filename = buildImageFilename(media, index, candidates.length);
    try {
      await safeLog('[ttdl] photo download', {
        index: index + 1,
        total: candidates.length,
        filename,
        url: shortUrlForLog(url),
      });
      const started = await octo.downloads.download(url, {
        filename,
        dirToken: dirToken || undefined,
        expectedMime: 'image/',
        checkMagicBytes: true,
        referer: REFERER,
        useSession: true,
        saveAs: false,
        wait: false,
        timeoutMs: 30_000,
      });
      if (started && started.state === 'cancelled') throw new Error('Сохранение отменено');

      const activeId = String((started && started.id) || '');
      currentDownloadId = activeId;
      let off = () => {};
      let progressSent = 0;
      let lastPercent = -1;
      let lastTick = 0;
      let watch = null;
      if (activeId && typeof octo.downloads.onChange === 'function') {
        off = octo.downloads.onChange((entry) => {
          if (!entry || entry.id !== activeId || entry.state !== 'progressing') return;
          if (watch) watch.tick(entry);
          if (progressSent >= 8) return;
          const percent = Math.round(Number(entry.percent) || 0);
          const now = Date.now();
          if (percent === lastPercent || now - lastTick < 750) return;
          lastPercent = percent;
          lastTick = now;
          progressSent += 1;
          showProgress(
            overlayId,
            `Картинка ${index + 1}/${candidates.length}`,
            `${percent}% · в очереди: ${remaining}`,
            percent,
          );
        });
      }
      watch = activeId ? startDownloadWatchdog(activeId) : null;

      let entry = null;
      try {
        const waited = await octo.downloads.wait(activeId, 300_000);
        entry = waited && waited.result ? waited.result : waited && waited.state ? waited : null;
        if (!entry || entry.state !== 'completed') {
          lastError = watch && watch.stalled
            ? 'загрузка зависла: 30 с без прогресса'
            : (waited && waited.error) || (entry && entry.error) || 'загрузка прервана';
          await safeLog('[ttdl] photo wait failed', { index: index + 1, error: lastError });
          continue;
        }
      } finally {
        if (watch) watch.stop();
        off();
        if (currentDownloadId === activeId) currentDownloadId = '';
      }
      saved.push(entry);
    } catch (error) {
      lastError = error.message;
      await safeLog('[ttdl] photo download error', { index: index + 1, error: lastError });
      if (isOctoRateLimit(lastError)) break;
    }
  }

  if (!saved.length) throw new Error(lastError || 'Картинка не сохранена');
  await markDownloaded(media.videoId, saved[saved.length - 1]);
  return { entry: saved[saved.length - 1], entries: saved, count: saved.length, audio: '' };
}

function u32(bytes, offset) {
  return (
    ((bytes[offset] << 24) |
      (bytes[offset + 1] << 16) |
      (bytes[offset + 2] << 8) |
      bytes[offset + 3]) >>>
    0
  );
}

function mp4Meta(bytes) {
  const meta = {
    duration: -1,
    width: 0,
    height: 0,
    hasMvhd: false,
    hasMehd: false,
    hasTkhd: false,
  };
  if (!bytes || bytes.length < 32) return meta;

  let mvhdTimescale = 0;
  let mehdRaw = 0;

  for (let i = 0; i <= bytes.length - 12; i += 1) {
    const b0 = bytes[i];
    const b1 = bytes[i + 1];
    const b2 = bytes[i + 2];
    const b3 = bytes[i + 3];

    const isMvhd = b0 === 109 && b1 === 118 && b2 === 104 && b3 === 100;
    const isMehd = b0 === 109 && b1 === 101 && b2 === 104 && b3 === 100;
    const isTkhd = b0 === 116 && b1 === 107 && b2 === 104 && b3 === 100;
    if (!isMvhd && !isMehd && !isTkhd) continue;

    const version = bytes[i + 4];
    if (version !== 0 && version !== 1) continue;

    if (isMvhd) {
      if (version === 0) {
        if (i + 24 > bytes.length) continue;
        const timescale = u32(bytes, i + 16);
        if (timescale > 0 && timescale < 1e9) {
          meta.hasMvhd = true;
          mvhdTimescale = timescale;
          const dur = u32(bytes, i + 20) / timescale;
          if (meta.duration <= 0 && dur > 0) meta.duration = dur;
        }
      } else {
        if (i + 36 > bytes.length) continue;
        const timescale = u32(bytes, i + 24);
        if (timescale > 0 && timescale < 1e9) {
          meta.hasMvhd = true;
          mvhdTimescale = timescale;
          const dur = (u32(bytes, i + 28) * 4294967296 + u32(bytes, i + 32)) / timescale;
          if (meta.duration <= 0 && dur > 0) meta.duration = dur;
        }
      }
    } else if (isMehd) {
      if (version === 0) {
        if (i + 12 > bytes.length) continue;
        const val = u32(bytes, i + 8);
        if (val > 0) {
          meta.hasMehd = true;
          mehdRaw = val;
        }
      } else {
        if (i + 16 > bytes.length) continue;
        const val = u32(bytes, i + 8) * 4294967296 + u32(bytes, i + 12);
        if (val > 0) {
          meta.hasMehd = true;
          mehdRaw = val;
        }
      }
    } else {
      const base = version === 0 ? i : i + 12;
      if (base + 88 > bytes.length) continue;
      meta.hasTkhd = true;
      if (meta.width > 0) continue;
      const width = u32(bytes, base + 80) / 65536;
      const height = u32(bytes, base + 84) / 65536;
      if (width > 0 && height > 0) {
        meta.width = Math.round(width);
        meta.height = Math.round(height);
      }
    }
  }

  if (meta.duration <= 0 && mvhdTimescale > 0 && mehdRaw > 0) {
    meta.duration = mehdRaw / mvhdTimescale;
  }
  return meta;
}

// Лента подгружает следующий ролик заранее. Текущий определяем по mvhd/mehd и
// размерам активного <video>: короткий 204-байтовый ответ и следующий ролик
// со случайно похожей длительностью не должны пройти в загрузку.
async function probeVideoCandidate(url, media) {
  const video = media.video || {};
  const expected = Number(video.duration) || 0;
  if (!expected) {
    return { status: 'unverified', score: Infinity, reason: 'no-expected-duration', meta: null };
  }
  if (probeCache.size > 300) probeCache.clear();
  const expectedWidth = Number(video.width) || 0;
  const expectedHeight = Number(video.height) || 0;
  const key = `${expectedWidth}x${expectedHeight}|${expected}|${url}`;
  const cached = probeCache.get(key);
  if (cached && Date.now() - cached.at < 120_000) return cached.result;

  const response = await pacedSessionFetch(
    url,
    {
      headers: { Range: 'bytes=0-262143' },
      responseType: 'bytes',
      timeoutMs: 15_000,
    },
    !(media && media.batch),
  );

  const byteLen =
    (response && response.bytes ? response.bytes.length : 0) || Number(response && response.size) || 0;

  await safeLog('[ttdl] session.fetch probe', {
    url: shortUrlForLog(url),
    ok: Boolean(response && response.ok),
    status: Number(response && response.status) || 0,
    size: byteLen,
    mimeType: String((response && response.mimeType) || ''),
    error: String((response && response.error) || ''),
  });

  if (!response || !response.ok) {
    const reason =
      (response && response.error) || `http-${Number(response && response.status) || 0}`;
    const result = { status: 'unverified', score: Infinity, reason, meta: null };
    probeCache.set(key, { result, at: Date.now() });
    return result;
  }

  const meta = mp4Meta(response.bytes);
  let result;

  if (meta.duration > 0) {
    const delta = Math.abs(meta.duration - expected);
    if (delta > Math.max(0.3, expected * 0.03)) {
      result = { status: 'mismatch', score: Infinity, reason: 'duration-mismatch', meta };
    } else if (meta.hasTkhd && meta.width === 0 && meta.height === 0 && expectedWidth && expectedHeight) {
      result = { status: 'mismatch', score: Infinity, reason: 'audio-only-tkhd', meta };
    } else {
      const sameSize =
        !expectedWidth ||
        !expectedHeight ||
        !meta.width ||
        !meta.height ||
        (meta.width === expectedWidth && meta.height === expectedHeight) ||
        (meta.width === expectedHeight && meta.height === expectedWidth);
      result = sameSize
        ? { status: 'match', score: delta, reason: 'ok', meta }
        : { status: 'mismatch', score: Infinity, reason: 'size-mismatch', meta };
    }
  } else if (byteLen < 1024) {
    result = { status: 'mismatch', score: Infinity, reason: `too-small:${byteLen}`, meta };
  } else {
    result = { status: 'unverified', score: Infinity, reason: 'no-mvhd-in-head', meta };
  }

  await safeLog('[ttdl] mp4Meta', {
    url: shortUrlForLog(url),
    duration: meta.duration,
    expected,
    width: meta.width,
    height: meta.height,
    expectedWidth,
    expectedHeight,
    hasMvhd: meta.hasMvhd,
    hasMehd: meta.hasMehd,
    hasTkhd: meta.hasTkhd,
    verdict: result.status,
    reason: result.reason,
    score: result.score === Infinity ? null : result.score,
  });

  probeCache.set(key, { result, at: Date.now() });
  return result;
}

async function pickCurrentCandidates(candidates, media, onStage) {
  const scored = [];
  let mismatchCount = 0;
  let unverifiedCount = 0;
  let rateLimited = false;
  let lastReason = '';
  const list = candidates.slice(0, 6);
  const notifyStage = (done) => {
    if (typeof onStage !== 'function') return;
    try {
      onStage(done, list.length);
    } catch {
      /* прогресс не должен ломать загрузку */
    }
  };

  // Раньше пробы шли строго по одной: шесть кандидатов по таймауту до 15 с —
  // и плашка «Подготовка загрузки» висела до 8+ секунд. Теперь батчи по три
  // параллельно; совпадение в батче останавливает дальнейшие проверки.
  for (let start = 0; start < list.length && !rateLimited; start += PROBE_CONCURRENCY) {
    const batch = list.slice(start, start + PROBE_CONCURRENCY);
    notifyStage(start);
    const results = await Promise.all(
      batch.map(async (url) => {
        try {
          return { url, probe: await probeVideoCandidate(url, media) };
        } catch (error) {
          return { url, error: String((error && error.message) || error) };
        }
      }),
    );
    for (const item of results) {
      if (item.error) {
        lastReason = item.error;
        await safeLog('[ttdl] session.fetch probe error', {
          url: shortUrlForLog(item.url),
          error: item.error,
        });
        if (isOctoRateLimit(item.error)) rateLimited = true;
        continue;
      }
      const probe = item.probe;
      lastReason = probe.reason || lastReason;
      if (probe.status === 'match') {
        scored.push({ url: item.url, score: probe.score });
      } else if (isOctoRateLimit(probe.reason)) {
        rateLimited = true;
      } else if (probe.status === 'mismatch') {
        mismatchCount += 1;
      } else {
        unverifiedCount += 1;
      }
    }
    notifyStage(Math.min(list.length, start + batch.length));
    if (scored.length || rateLimited) break;
  }

  scored.sort((a, b) => a.score - b.score);
  return {
    confirmed: [...new Set(scored.map((item) => item.url))],
    mismatchCount,
    unverifiedCount,
    rateLimited,
    lastReason,
  };
}

function rememberResource(item) {
  if (
    !item ||
    !isVideoMime(item.mimeType) ||
    ![200, 206].includes(Number(item.status)) ||
    !isTikTokVideoUrl(item.url)
  ) {
    return;
  }
  const existing = resourceCache.findIndex((entry) => entry.url === item.url);
  const record = { ...item, seenAt: Date.now() };
  if (existing >= 0) {
    resourceCache[existing] = {
      ...resourceCache[existing],
      ...record,
      contentLength: Math.max(
        Number(resourceCache[existing].contentLength) || 0,
        Number(record.contentLength) || 0,
      ),
    };
  } else {
    resourceCache.push(record);
    if (resourceCache.length > 120) resourceCache.shift();
  }
}

async function resourceCandidates(media) {
  let resources = [];
  try {
    resources = await octo.page.getResources({ kind: 'video', limit: 100 });
  } catch (error) {
    await safeLog('[ttdl] page.getResources error', error.message);
  }
  if (!Array.isArray(resources)) resources = [];

  const currentPage = String(media.url || '');
  const byUrl = new Map();
  let droppedNonVideo = 0;
  let droppedStatus = 0;
  let droppedUrl = 0;

  for (const item of [...resources, ...resourceCache]) {
    if (!item) continue;
    if (!isVideoMime(item.mimeType)) {
      droppedNonVideo += 1;
      continue;
    }
    if (![200, 206].includes(Number(item.status))) {
      droppedStatus += 1;
      continue;
    }
    if (!isTikTokVideoUrl(item.url)) {
      droppedUrl += 1;
      continue;
    }
    const prev = byUrl.get(item.url);
    if (!prev || (Number(item.contentLength) || 0) > (Number(prev.contentLength) || 0)) {
      byUrl.set(item.url, item);
    }
  }

  const usable = [...byUrl.values()];
  const anchorTime = Number(media.changedAt) || videoChangedAt;

  // Поток текущего ролика запрашивается в момент смены видео или незадолго до него;
  // всё, что подгрузилось позже, чаще всего — предзагрузка следующих роликов.
  const closeness = (item) =>
    anchorTime
      ? Math.abs((Number(item.timestamp || item.seenAt) || 0) - anchorTime)
      : -(Number(item.timestamp || item.seenAt) || 0);

  usable.sort((a, b) => {
    const aPage = !a.pageUrl || !currentPage || a.pageUrl === currentPage ? 1 : 0;
    const bPage = !b.pageUrl || !currentPage || b.pageUrl === currentPage ? 1 : 0;
    return (
      bPage - aPage ||
      closeness(a) - closeness(b) ||
      (Number(b.contentLength) || 0) - (Number(a.contentLength) || 0) ||
      candidateRank(b.url) - candidateRank(a.url)
    );
  });

  await safeLog('[ttdl] page.getResources', {
    kind: 'video',
    rawResources: resources.length,
    cached: resourceCache.length,
    usable: usable.length,
    dropped: { nonVideo: droppedNonVideo, status: droppedStatus, url: droppedUrl },
    pageUrl: currentPage,
    anchorTime,
    sample: usable.slice(0, 4).map((item) => ({
      url: shortUrlForLog(item.url),
      status: item.status,
      mimeType: item.mimeType,
      contentLength: item.contentLength || 0,
      tsDeltaMs: anchorTime ? (Number(item.timestamp || item.seenAt) || 0) - anchorTime : null,
    })),
  });

  return usable.map((item) => item.url);
}

async function fallbackCandidates(media) {
  const id = videoIdOf(media);
  try {
    const raw = await octo.page.run(EXTRACT, { videoId: id });
    const rawUrls = Array.isArray(raw) ? raw : raw && Array.isArray(raw.urls) ? raw.urls : [];
    const author = !Array.isArray(raw) && raw && raw.author ? String(raw.author) : '';
    const pageUrl = !Array.isArray(raw) && raw && raw.pageUrl ? String(raw.pageUrl) : '';
    const source = !Array.isArray(raw) && raw && raw.source ? String(raw.source) : Array.isArray(raw) ? 'array' : '';

    if (author && !media.author) {
      media.author = author;
    }

    const urls = [...new Set(rawUrls.filter(isTikTokVideoUrl))].sort(
      (a, b) => candidateRank(b) - candidateRank(a),
    );

    await safeLog('[ttdl] page.run', {
      videoId: id,
      source: source || 'none',
      extractedAuthor: author,
      extractedPageUrl: pageUrl,
      count: urls.length,
      urls: urls.map(shortUrlForLog),
    });

    return { urls, author, pageUrl, source };
  } catch (error) {
    await safeLog('[ttdl] page.run error', { videoId: id, error: error.message });
    return { urls: [], author: '', pageUrl: '', source: 'error' };
  }
}

function formatDiagnosticError(diag) {
  if (diag.rateLimited) {
    return 'Достигнут лимит сессионных запросов Octo (60/мин); подождите ~1 мин и повторите';
  }
  if (/Redirect was cancelled/i.test(diag.pageError || '')) {
    return 'TikTok вернул редирект вместо страницы ролика, а его поток в сетевом буфере не подтвердился. Открой ролик отдельной страницей (не лентой) и повтори — ссылка уже в буфере обмена';
  }
  if (diag.fromPageCount > 0 && diag.mismatchCount > 0 && !diag.confirmedCount) {
    return `В сетевом буфере пока только потоки других роликов (${diag.mismatchCount} не совпали по длительности/размеру)`;
  }
  if (diag.fromPageCount > 0 && !diag.confirmedCount) {
    return `Найдено потоков в page:network: ${diag.fromPageCount}, но ни один не подтвердился (${diag.probeReason || 'нет mvhd'})`;
  }
  if (diag.pageError) {
    return diag.pageError;
  }
  return 'В page:network нет видеопотоков и гидрация страницы недоступна';
}

async function collectCandidates(media, onStage) {
  const id = videoIdOf(media);

  // 1) Сначала читаем DOM/React/гидрацию текущей страницы — 0 сетевых вызовов.
  const extracted = await fallbackCandidates(media);
  let trusted = [...new Set(extracted.urls)];
  if (trusted.length) {
    await safeLog('[ttdl] candidates', {
      videoId: id,
      source: extracted.source || 'page.run',
      trustedCount: trusted.length,
      finalCount: trusted.length,
    });
    return { candidates: trusted, diag: { source: extracted.source || 'page.run' } };
  }

  // 2) Уточняем конкретный videoId через страницу TikTok (с @author из DOM,
  // чтобы не ловить редирект и не перепутать ролик с предзагрузкой в page:network).
  let pageError = '';
  let rateLimited = false;
  try {
    const fromTikTok = await resolveFromTikTokPage(media, extracted);
    trusted = [...new Set(fromTikTok)];
    if (trusted.length) {
      await safeLog('[ttdl] candidates', {
        videoId: id,
        source: 'session.page',
        trustedCount: trusted.length,
        finalCount: trusted.length,
      });
      return { candidates: trusted, diag: { source: 'session.page' } };
    }
  } catch (error) {
    pageError = String((error && error.message) || error);
    if (isOctoRateLimit(pageError)) rateLimited = true;
    await safeLog('[ttdl] session.fetch page error', { videoId: id, error: pageError });
  }

  // 3) Если страница TikTok не дала гидрацию для videoId (редирект/ошибка/пусто),
  // проверяем page:network и сверяем mvhd/mehd + tkhd с активным <video>.
  const fromPage = media.batch ? [] : await resourceCandidates(media);
  let probeResult = {
    confirmed: [],
    mismatchCount: 0,
    unverifiedCount: 0,
    rateLimited,
    lastReason: '',
  };

  if (fromPage.length && !rateLimited) {
    probeResult = await pickCurrentCandidates(fromPage, media, onStage);
    if (probeResult.confirmed.length) {
      await safeLog('[ttdl] candidates', {
        videoId: id,
        source: 'mvhd',
        fromPageCount: fromPage.length,
        confirmedCount: probeResult.confirmed.length,
        finalCount: probeResult.confirmed.length,
      });
      return {
        candidates: probeResult.confirmed,
        diag: { source: 'mvhd', fromPageCount: fromPage.length },
      };
    }
  }

  const diag = {
    source: 'none',
    fromPageCount: fromPage.length,
    confirmedCount: 0,
    mismatchCount: probeResult.mismatchCount,
    unverifiedCount: probeResult.unverifiedCount,
    probeReason: probeResult.lastReason,
    rateLimited: rateLimited || probeResult.rateLimited,
    pageError,
  };

  await safeLog('[ttdl] candidates', {
    videoId: id,
    ...diag,
    finalCount: 0,
  });

  return { candidates: [], diag };
}

function shortPath(raw) {
  const value = String(raw || '');
  if (!value) return 'неизвестный путь';
  return value.length > 140 ? `${value.slice(0, 64)}…${value.slice(-70)}` : value;
}

// Одна плашка вверху по центру (id: 'ttdl', position: 'top'), чтобы не было
// двух оверлеев и лишних вызовов octo.ui.overlay.show (квота 60/мин).
function showResult(id, text, subtext, tone) {
  return octo.ui.overlay
    .show({
      id: TTDL_OVERLAY_ID,
      text: String(text || '').slice(0, 200),
      subtext: String(subtext || '').slice(0, 120),
      tone,
      progress: tone === 'success' ? 100 : undefined,
      position: 'top',
      timeoutMs: tone === 'success' ? 7000 : 6000,
    })
    .catch(() => null);
}

function showProgress(id, text, subtext, progress) {
  return octo.ui.overlay
    .show({
      id: TTDL_OVERLAY_ID,
      text: String(text || '').slice(0, 200),
      subtext: String(subtext || '').slice(0, 120),
      progress: Math.max(0, Math.min(100, Math.round(Number(progress) || 0))),
      position: 'top',
      timeoutMs: 0,
    })
    .catch(() => null);
}

function readSettings() {
  const values = octo.settings.get();
  extractAudioEnabled = values.extract_audio === true;
  openFolderEnabled = values.open_folder === true;
}

async function loadFolderChoice() {
  const value = await octo.storage.get(FOLDER_KEY).catch(() => null);
  if (value && typeof value === 'object' && typeof value.name === 'string' && value.name.trim()) {
    dirName = value.name.trim().slice(0, 120);
  }
}

function folderDescription() {
  if (dirToken) return `Сейчас: «${dirName}». Клик — выбрать другую папку.`;
  if (dirName) {
    return `Была выбрана: «${dirName}» — клик перевыдаст доступ (токен сгорает при перезапуске Octo).`;
  }
  return 'По умолчанию — «Загрузки». Клик — выбрать свою папку.';
}

async function updateFolderRow() {
  await octo.ui.updatePanelRow('save-folder', { description: folderDescription() }).catch(() => {});
}

async function pickDownloadFolder() {
  let picked = null;
  try {
    picked = await octo.downloads.pickDirectory({
      title: 'Папка для скачивания видео и картинок',
    });
  } catch (error) {
    const message = String((error && error.message) || error);
    await safeLog('[ttdl] downloads.pickDirectory error', message);
    await showResult('ttdl-result', 'Не удалось выбрать папку', message.slice(0, 120), 'error');
    return;
  }
  if (!picked || !picked.token) {
    await safeLog('[ttdl] downloads.pickDirectory cancelled', { hasName: Boolean(dirName) });
    return;
  }
  dirToken = String(picked.token);
  dirName = String(picked.name || '').slice(0, 120);
  dirChoiceSkipped = false;
  await octo.storage.set(FOLDER_KEY, { name: dirName }).catch(() => {});
  await safeLog('[ttdl] downloads.pickDirectory', { name: dirName });
  await updateFolderRow();
  await showResult(
    'ttdl-result',
    'Папка выбрана',
    `Скачивания будут идти в «${dirName || 'выбранную папку'}»`,
    'success',
  );
}

async function resetDownloadFolder() {
  dirToken = '';
  dirName = '';
  dirChoiceSkipped = true;
  await octo.storage.set(FOLDER_KEY, {}).catch(() => {});
  await safeLog('[ttdl] downloads.folder reset', { toDefault: true });
  await updateFolderRow();
  await showResult(
    'ttdl-result',
    'Папка сброшена',
    'Загрузки снова идут в папку «Загрузки» Octo',
    'success',
  );
}

// Токен папки живёт только в памяти: после перезапуска Octo имя папки ещё
// хранится в storage, а доступ нужно перевыдать диалогом. Просим папку один
// раз за сессию; если пользователь отменил диалог — тихо качаем в стандартные
// «Загрузки» и не дёргаем диалог на каждой загрузке.
async function ensureDirToken() {
  if (dirToken || dirChoiceSkipped || !dirName) return dirToken;
  await pickDownloadFolder();
  if (!dirToken) dirChoiceSkipped = true;
  return dirToken;
}

async function downloadedMap() {
  const value = await octo.storage.get(DOWNLOADED_KEY).catch(() => null);
  return value && typeof value === 'object' ? value : {};
}

async function markDownloaded(videoId, entry) {
  const map = await downloadedMap();
  map[String(videoId)] = {
    filename: entry.filename || '',
    path: entry.path || '',
    at: Date.now(),
  };
  await octo.storage.set(DOWNLOADED_KEY, map).catch(() => {});
}

function snapshotMedia(media) {
  const photo = isPhotoPost(media);
  const played = Math.max(0, Number(media.video && media.video.time) || 0);
  const images = Array.isArray(media.images)
    ? [...new Set(media.images.filter((url) => isTikTokImageUrl(url)))]
    : [];
  return {
    kind: photo ? 'photo' : 'video',
    videoId: photo ? photoIdOf(media) : videoIdOf(media),
    author: String(media.author || ''),
    authorName: String(media.authorName || ''),
    url: String(media.url || ''),
    videoUrl: String(media.videoUrl || ''),
    poster: String(media.poster || ''),
    images: images,
    fromCurrent: media.fromCurrent === true,
    changedAt: videoChangedAt || Date.now() - played * 1000,
    video: {
      duration: Number(media.video && media.video.duration) || 0,
      width: Number(media.video && media.video.width) || 0,
      height: Number(media.video && media.video.height) || 0,
    },
  };
}

async function updateQueueBadge() {
  await octo.ui
    .updatePanelRow('save-video', {
      badge: queue.length ? String(queue.length) : '',
    })
    .catch(() => {});
}

async function enqueueCurrent() {
  const results = await Promise.allSettled([
    octo.page.getMediaInfo(),
    currentPostInfo(),
  ]);
  let media = results[0].status === 'fulfilled' ? results[0].value : null;
  const current = results[1].status === 'fulfilled' ? results[1].value : null;
  if (results[0].status === 'rejected') {
    await safeLog('[ttdl] getMediaInfo error', results[0].reason && results[0].reason.message);
  }
  media = mergeCurrentMedia(media, current);
  if (!media || (!media.videoId && !(current && current.ok))) {
    await showResult('ttdl-result', 'Не найден текущий ролик TikTok', '', 'error');
    return;
  }

  await safeLog('[ttdl] currentPost', current && current.ok
    ? {
        kind: current.kind,
        videoId: String(current.videoId || ''),
        author: String(current.author || ''),
        index: Number(current.index) || 0,
        imageCount: Array.isArray(current.images) ? current.images.length : 0,
        poster: String(current.poster || '').slice(0, 100),
        rect: current.rect || null,
        pageUrl: String(current.pageUrl || ''),
      }
    : { ok: false, diag: String((current && current.diag) || '') });

  await safeLog('[ttdl] getMediaInfo', {
    url: String(media.url || ''),
    videoUrl: String(media.videoUrl || ''),
    videoId: String(media.videoId || ''),
    author: String(media.author || ''),
    authorName: String(media.authorName || ''),
    duration: Number(media.video && media.video.duration) || 0,
    width: Number(media.video && media.video.width) || 0,
    height: Number(media.video && media.video.height) || 0,
    currentSrc: String((media.video && media.video.currentSrc) || '').slice(0, 120),
    sources: Array.isArray(media.sources) ? media.sources.slice(0, 4) : [],
  });

  const snapshot = snapshotMedia(media);
  if (!videoChangedAt) {
    videoChangedAt = snapshot.changedAt;
  }
  if (!snapshot.videoId) {
    await showResult('ttdl-result', 'Не найден текущий ролик TikTok', '', 'error');
    return;
  }

  const videoId = snapshot.videoId;
  if (queue.some((item) => item.videoId === videoId)) {
    await showResult('ttdl-result', 'Уже в очереди', `videoId ${videoId}`, 'error');
    return;
  }

  const map = await downloadedMap();
  if (map[videoId]) {
    await showResult(
      'ttdl-result',
      'Уже скачано',
      shortPath(map[videoId].path || map[videoId].filename),
      'error',
    );
    return;
  }

  queue.push(snapshot);
  await updateQueueBadge();

  if (processing) {
    await showResult(
      'ttdl-result',
      'Добавлено в очередь',
      `В очереди: ${queue.length} · videoId ${videoId}`,
      'success',
    );
  } else {
    processQueue().catch((error) => {
      safeLog('[ttdl] queue error', error.message);
    });
  }
}

async function downloadOne(media, overlayId, remaining) {
  if (media.kind === 'photo' || isPhotoPost(media)) {
    return downloadPhoto(media, overlayId, remaining);
  }

  await ensureDirToken();
  const { candidates: found, diag } = await collectCandidates(media, (done, total) => {
    showProgress(
      overlayId,
      'Подготовка загрузки',
      `Проверяю видеопотоки… ${done}/${total} · в очереди: ${remaining}`,
      0,
    );
  });
  const candidates = found.slice(0, 3);

  await safeLog('[ttdl] downloads.download input', {
    videoId: media.videoId,
    count: candidates.length,
    source: diag.source,
    urls: candidates.map(shortUrlForLog),
  });

  if (!candidates.length) {
    if (media.batch) {
      throw new Error('TikTok не отдал медиапоток для этого ролика (удалён, приватный или это фото). Ролик пропущен.');
    }
    await octo.clipboard.write(media.videoUrl || media.url).catch(() => {});
    throw new Error(formatDiagnosticError(diag));
  }

  const filename = buildFilename(media);
  let lastError = '';

  for (const url of candidates) {
    try {
      await safeLog('[ttdl] downloads.download', {
        url: shortUrlForLog(url),
        filename,
        videoId: media.videoId,
        folder: dirToken ? dirName : '(default Downloads)',
      });

      const started = await octo.downloads.download(url, {
        filename,
        dirToken: dirToken || undefined,
        expectedMime: 'video/',
        checkMagicBytes: true,
        referer: REFERER,
        useSession: true,
        saveAs: false,
        wait: false,
        timeoutMs: 30_000,
      });

      await safeLog('[ttdl] downloads.download started', started);
      if (started && started.state === 'cancelled') throw new Error('Сохранение отменено');

      const activeId = String((started && started.id) || '');
      currentDownloadId = activeId;
      let off = () => {};
      let progressSent = 0;
      let lastPercent = -1;
      let lastTick = 0;
      let watch = null;

      if (activeId && typeof octo.downloads.onChange === 'function') {
        off = octo.downloads.onChange((entry) => {
          if (!entry || entry.id !== activeId || entry.state !== 'progressing') return;
          if (watch) watch.tick(entry);
          if (progressSent >= 8) return;
          const percent = Math.round(Number(entry.percent) || 0);
          const now = Date.now();
          if (percent === lastPercent || now - lastTick < 750) return;
          lastPercent = percent;
          lastTick = now;
          progressSent += 1;
          const received = ((Number(entry.receivedBytes) || 0) / 1048576).toFixed(1);
          const total = ((Number(entry.totalBytes) || 0) / 1048576).toFixed(1);
          safeLog('[ttdl] downloads.onChange', {
            activeId,
            percent,
            receivedBytes: entry.receivedBytes,
            totalBytes: entry.totalBytes,
          });
          showProgress(
            overlayId,
            `Загрузка ${percent}%`,
            `В очереди: ${remaining} · ${received}/${total} МБ`,
            percent,
          );
        });
      }
      watch = activeId ? startDownloadWatchdog(activeId) : null;

      let entry = null;
      try {
        const waited = await octo.downloads.wait(activeId, 300_000);
        entry = waited && waited.result ? waited.result : waited && waited.state ? waited : null;
        await safeLog('[ttdl] downloads.wait', waited);
        if (!entry || entry.state !== 'completed') {
          lastError = watch && watch.stalled
            ? 'загрузка зависла: 30 с без прогресса'
            : (waited && waited.error) || (entry && entry.error) || 'загрузка прервана';
          continue;
        }
      } finally {
        if (watch) watch.stop();
        off();
        if (currentDownloadId === activeId) currentDownloadId = '';
      }

      let audio = '';
      if (extractAudioEnabled && entry.id) {
        try {
          await octo.downloads.extractAudio(entry.id);
          audio = ' · MP3 извлечён';
          await safeLog('[ttdl] downloads.extractAudio', { id: entry.id, ok: true });
        } catch (error) {
          audio = ` · MP3: ${error.message}`;
          await safeLog('[ttdl] downloads.extractAudio', {
            id: entry.id,
            ok: false,
            error: error.message,
          });
        }
      }

      await markDownloaded(media.videoId, entry);
      await safeLog('[ttdl] markDownloaded', {
        videoId: media.videoId,
        filename: entry.filename,
        path: entry.path,
      });
      return { entry, audio };
    } catch (error) {
      lastError = error.message;
      await safeLog('[ttdl] downloads.download error', {
        videoId: media.videoId,
        error: lastError,
      });
      if (isOctoRateLimit(lastError)) break;
    }
  }

  throw new Error(lastError || 'Загрузка не удалась');
}

async function processQueue() {
  if (processing) return;
  processing = true;
  lastSavedEntryId = '';
  try {
    while (queue.length) {
      const media = queue[0];
      const remainingBefore = queue.length;
      await showProgress(
        TTDL_OVERLAY_ID,
        'Подготовка загрузки',
        `В очереди: ${remainingBefore} · videoId ${media.videoId}`,
        0,
      );

      let outcome = null;
      let failure = '';
      try {
        outcome = await downloadOne(media, TTDL_OVERLAY_ID, remainingBefore - 1);
      } catch (error) {
        failure = String(error && error.message ? error.message : error);
        await octo.clipboard.write(media.videoUrl || media.url).catch(() => {});
      }

      const remaining = queue.length - 1;
      if (outcome) {
        const saved = outcome.entries && outcome.entries.length ? outcome.entries : [outcome.entry];
        const first = saved[0] || outcome.entry;
        if (first && first.id) lastSavedEntryId = String(first.id);
        const countSuffix = saved.length > 1 ? ` · ${saved.length} файлов` : '';
        const nameList =
          saved.length > 3
            ? `${saved
                .slice(0, 3)
                .map((item) => item.filename)
                .join(', ')} и ещё ${saved.length - 3}`
            : saved.map((item) => item.filename).join(', ');
        await showResult(
          'ttdl-result',
          media.kind === 'photo' ? '🖼 Картинка сохранена' : '🎬 Ролик скачан',
          `${nameList || first.filename} → ${shortPath(first.path)}${outcome.audio || ''}${countSuffix}${remaining ? ` · в очереди ${remaining}` : ''}`,
          'success',
        );
      } else {
        await showResult(
          'ttdl-result',
          'Не удалось скачать ролик',
          `${failure || 'причина неизвестна'}${remaining ? ` · в очереди ${remaining}` : ''}`,
          'error',
        );
      }

      if (batchRun) {
        const savedForStats = outcome
          ? (outcome.entries && outcome.entries.length ? outcome.entries : [outcome.entry])
          : [];
        batchRun.bytes += savedForStats.reduce(
          (sum, item) => sum + (Number(item && item.totalBytes) || 0),
          0,
        );
        batchRun.done += 1;
        if (!outcome) batchRun.failed += 1;
        await postBatch({
          type: 'progress',
          phase: 'download',
          done: batchRun.done,
          total: batchRun.total,
          failed: batchRun.failed,
          bytes: batchRun.bytes,
          current: String(media.videoId || ''),
        });
      }

      queue.shift();
      await updateQueueBadge();

      if (batchRun && queue.length) {
        const burst = batchRun.done > 0 && batchRun.done % BATCH_BURST_SIZE === 0;
        const waitMs = burst
          ? BATCH_BURST_PAUSE_MS
          : BATCH_ITEM_GAP_MS + Math.floor(Math.random() * BATCH_ITEM_JITTER_MS);
        await postBatch({
          type: 'throttle',
          waitMs,
          until: Date.now() + waitMs,
          done: batchRun.done,
          total: batchRun.total,
          burst,
        });
        await safeLog('[ttdl] batch throttle', {
          waitMs,
          done: batchRun.done,
          total: batchRun.total,
          burst,
        });
        await sleep(waitMs);
      }
    }
  } finally {
    processing = false;
    // Один вызов на всю очередь: пачка видео не открывает проводник N раз.
    if (batchRun) {
      await postBatch({ type: 'done', done: batchRun.done, total: batchRun.total, failed: batchRun.failed, bytes: batchRun.bytes });
      batchRun = null;
    }
    if (openFolderEnabled && lastSavedEntryId && typeof octo.downloads.showInFolder === 'function') {
      await octo.downloads.showInFolder(lastSavedEntryId).catch(() => {});
      await safeLog('[ttdl] downloads.showInFolder', lastSavedEntryId);
    }
    lastSavedEntryId = '';
  }
}


async function postBatch(data) {
  try {
    if (!octo.ui.window || typeof octo.ui.window.postMessage !== 'function') return;
    await octo.ui.window.postMessage(BATCH_WINDOW_ID, data).catch(() => null);
  } catch {
    /* окно могло закрыться */
  }
}

async function proxyBatchCover(url) {
  const value = String(url || '');
  if (!isTikTokImageUrl(value)) {
    await postBatch({ type: 'cover-error', url: value });
    return;
  }
  if (batchCoverCache.has(value)) {
    await postBatch({ type: 'cover', url: value, data: batchCoverCache.get(value) });
    return;
  }
  const job = async () => {
    const response = await pacedSessionFetch(value, {
      method: 'GET',
      responseType: 'base64',
      timeoutMs: 15_000,
    });
    if (!response || !response.ok || !response.base64) {
      throw new Error((response && response.error) || `HTTP ${response ? response.status : 0}`);
    }
    const mime = String(response.mimeType || 'image/jpeg').split(';')[0] || 'image/jpeg';
    const data = `data:${mime};base64,${response.base64}`;
    if (batchCoverCache.size >= 400) {
      const first = batchCoverCache.keys().next().value;
      if (first) batchCoverCache.delete(first);
    }
    batchCoverCache.set(value, data);
    await postBatch({ type: 'cover', url: value, data });
  };
  batchCoverChain = batchCoverChain.then(job, job).catch(async (error) => {
    await safeLog('[ttdl] batch cover error', { url: shortUrlForLog(value), error: error.message });
    await postBatch({ type: 'cover-error', url: value });
  });
  return batchCoverChain;
}

async function openBatchWindow() {
  const api = octo.ui.window;
  if (!api || typeof api.open !== 'function') {
    await showResult('ttdl-result', 'Окно выбора недоступно', 'Нужно разрешение ui:window', 'error');
    return false;
  }
  if (!offBatchWindowMessage && typeof api.onMessage === 'function') {
    offBatchWindowMessage = api.onMessage(({ id, data }) => {
      if (String(id || '') !== BATCH_WINDOW_ID) return;
      handleBatchMessage(data).catch((error) => {
        safeLog('[ttdl] batch message error', error && error.message);
      });
    });
  }
  try {
    await api.open({
      id: BATCH_WINDOW_ID,
      file: 'batch.html',
      title: 'Пакетное скачивание TikTok',
      width: 1040,
      height: 780,
      minWidth: 680,
      minHeight: 500,
    });
    return true;
  } catch (error) {
    await safeLog('[ttdl] batch window open error', error && error.message);
    await showResult('ttdl-result', 'Не удалось открыть окно', error && error.message, 'error');
    return false;
  }
}

function batchSnapshot(item) {
  const photo = item && item.kind === 'photo';
  return {
    kind: photo ? 'photo' : 'video',
    videoId: String((item && item.id) || ''),
    author: String((item && item.author) || ''),
    authorName: String((item && item.author) || ''),
    url: String((item && item.url) || ''),
    videoUrl: String((item && item.url) || ''),
    poster: String((item && item.cover) || ''),
    images: photo && item.cover ? [String(item.cover)] : [],
    fromCurrent: false,
    changedAt: Date.now(),
    video: { duration: 0, width: 0, height: 0 },
    batch: true,
  };
}

async function collectBatch(limit = 0) {
  if (batchCollecting) return;
  if (batchRun) {
    await postBatch({ type: 'error', text: 'Сначала дождитесь окончания текущей загрузки' });
    return;
  }
  batchCollecting = true;
  batchStopCollecting = false;
  batchLimit = Math.max(0, Math.floor(Number(limit) || 0));
  batchItems = [];
  batchSource = '';
  if (!(await openBatchWindow())) {
    batchCollecting = false;
    return;
  }
  await postBatch({ type: 'status', phase: 'collect', text: 'Собираю посты на текущей вкладке…', count: 0 });

  let lastCount = -1;
  let emptyRounds = 0;
  let stopped = false;
  const deadline = Date.now() + 90_000;
  try {
    for (let round = 0; round < 120; round += 1) {
      if (batchStopCollecting) {
        await postBatch({
          type: 'status',
          phase: 'collect',
          text: 'Сбор остановлен, показываю найденное',
          count: batchItems.length,
        });
        break;
      }
      if (batchLimit > 0 && batchItems.length >= batchLimit) {
        await postBatch({
          type: 'status',
          phase: 'collect',
          text: `Собрано ${batchItems.length} (лимит), показываю найденное`,
          count: batchItems.length,
        });
        break;
      }
      if (Date.now() >= deadline) {
        await postBatch({
          type: 'status',
          phase: 'collect',
          text: 'Лимит времени сбора, показываю найденное',
          count: batchItems.length,
        });
        break;
      }
      let step = null;
      try {
        step = await Promise.race([
          octo.page.run(BATCH_COLLECT_STEP),
          new Promise((_, reject) => {
            setTimeout(() => reject(new Error('collect-timeout')), 12_000);
          }),
        ]);
      } catch (error) {
        await safeLog('[ttdl] batch collect error', error && error.message);
        if (String(error && error.message || '') === 'collect-timeout') {
          await postBatch({
            type: 'status',
            phase: 'collect',
            text: 'Страница не ответила, показываю найденное',
            count: batchItems.length,
          });
          break;
        }
      }
      if (!step || step.ok !== true) {
        const diag = String((step && step.diag) || 'error');
        await postBatch({
          type: 'error',
          text:
            diag === 'not-profile'
              ? 'Открой профиль TikTok → «Лайкнутые», «Избранное» или коллекцию, затем повтори.'
              : `Не удалось собрать список: ${diag}`,
        });
        stopped = true;
        break;
      }
      if (step.source) batchSource = String(step.source);
      for (const item of Array.isArray(step.items) ? step.items : []) {
        const id = String((item && item.id) || '');
        if (!id) continue;
        if (!batchItems.some((existing) => existing.id === id)) {
          batchItems.push({
            id,
            kind: item.kind === 'photo' ? 'photo' : 'video',
            url: String(item.url || ''),
            cover: String(item.cover || ''),
            author: String(item.author || ''),
            desc: String(item.desc || '').slice(0, 160),
          });
        }
      }
      await postBatch({
        type: 'progress',
        phase: 'collect',
        count: batchItems.length,
        source: batchSource,
        round: round + 1,
      });
      if (batchItems.length === lastCount) emptyRounds += 1;
      else emptyRounds = 0;
      lastCount = batchItems.length;
      if (step.atBottom && emptyRounds >= 2) break;
      if (emptyRounds >= 6) break;
      await new Promise((resolve) => setTimeout(resolve, 900));
    }
  } finally {
    batchCollecting = false;
  }
  if (stopped) return;

  const map = await downloadedMap();
  await postBatch({
    type: 'ready',
    source: batchSource || 'Текущая вкладка',
    items: batchItems,
    downloaded: map,
    total: batchItems.length,
  });
}

async function startBatchDownload(ids) {
  if (batchRun) {
    await postBatch({ type: 'error', text: 'Загрузка уже идёт' });
    return;
  }
  if (processing || queue.length) {
    await postBatch({ type: 'error', text: 'Сначала дождитесь окончания текущей очереди' });
    return;
  }
  const wanted = new Set((Array.isArray(ids) ? ids : []).map((id) => String(id || '')).filter(Boolean));
  const map = await downloadedMap();
  const selected = batchItems.filter((item) => wanted.has(item.id) && !map[item.id]);
  if (!selected.length) {
    await postBatch({ type: 'error', text: 'Ничего не выбрано или всё уже скачано' });
    return;
  }
  batchRun = { total: selected.length, done: 0, failed: 0, bytes: 0 };
  for (const item of selected) queue.push(batchSnapshot(item));
  await updateQueueBadge();
  await postBatch({
    type: 'started',
    total: selected.length,
    folder: dirName || 'Загрузки',
  });
  processQueue().catch(async (error) => {
    batchRun = null;
    await postBatch({ type: 'error', text: String((error && error.message) || error) });
  });
}

async function handleBatchMessage(data) {
  if (!data || typeof data !== 'object') return;
  const type = String(data.type || '');
  if (type === 'cover') {
    await proxyBatchCover(data.url);
    return;
  }
  if (type === 'ready') {
    if (batchCollecting) {
      await postBatch({ type: 'status', phase: 'collect', text: 'Собираю посты…', count: batchItems.length });
    } else if (batchItems.length) {
      const map = await downloadedMap();
      await postBatch({
        type: 'ready',
        source: batchSource || 'Текущая вкладка',
        items: batchItems,
        downloaded: map,
        total: batchItems.length,
      });
    } else {
      await postBatch({
        type: 'status',
        phase: 'idle',
        text: 'Открой профиль TikTok → «Лайкнутые», «Избранное» или коллекцию, затем нажми «Собрать».',
      });
    }
    return;
  }
  if (type === 'stop-collect') {
    batchStopCollecting = true;
    return;
  }
  if (type === 'collect') {
    await collectBatch(Number(data.limit) || 0);
    return;
  }
  if (type === 'download') {
    await startBatchDownload(data.ids);
    return;
  }
  if (type === 'cancel-current') {
    if (currentDownloadId) {
      await safeLog('[ttdl] batch cancel current', { id: currentDownloadId });
      await octo.downloads.cancel(currentDownloadId).catch(() => {});
      await postBatch({ type: 'status', phase: 'download', text: 'Отменяю текущую загрузку…' });
    }
    return;
  }
  if (type === 'close') {
    await octo.ui.window.close(BATCH_WINDOW_ID).catch(() => null);
  }
}

octo.onActivate(async () => {
  readSettings();
  await loadFolderChoice();
  await octo.ui.panelRow({
    id: 'save-video',
    label: '💾 Скачать видео',
    description: 'Клик добавляет ролик в очередь; повторные клики — ещё ролики.',
    run: enqueueCurrent,
  });
  await octo.ui.panelRow({
    id: 'batch-download',
    label: '📦 Пакетное скачивание',
    description: 'Собрать лайкнутые, избранное или коллекцию с текущей вкладки.',
    run: collectBatch,
  });
  await octo.ui.panelRow({
    id: 'save-folder',
    label: '📁 Папка загрузок',
    description: folderDescription(),
    run: pickDownloadFolder,
  });
  if (octo.commands && typeof octo.commands.add === 'function') {
    await octo.commands.add({
      id: 'batch-download',
      label: '📦 | Пакетное скачивание',
      run: collectBatch,
    }).catch(() => {});
  }
  if (typeof octo.page.onResource === 'function') {
    offResource = octo.page.onResource(rememberResource, { kind: 'video' });
  }
  if (typeof octo.page.onVideoChange === 'function') {
    offVideoChange = octo.page.onVideoChange(() => {
      videoChangedAt = Date.now();
    });
  }
  await updateQueueBadge();
});

octo.onSettingsChange(() => {
  readSettings();
});

// Кнопки-настройки манифеста (type: 'action'): выбор и сброс папки загрузок.
if (typeof octo.onSettingAction === 'function') {
  octo.onSettingAction((key) => {
    if (key === 'pick_folder') {
      pickDownloadFolder().catch(() => {});
    } else if (key === 'reset_folder') {
      resetDownloadFolder().catch(() => {});
    }
  });
}

octo.onDeactivate(async () => {
  if (typeof offResource === 'function') offResource();
  if (typeof offVideoChange === 'function') offVideoChange();
  if (typeof offBatchWindowMessage === 'function') {
    try { offBatchWindowMessage(); } catch { /* уже снят */ }
    offBatchWindowMessage = null;
  }
  if (octo.commands && typeof octo.commands.remove === 'function') {
    await octo.commands.remove('batch-download').catch(() => {});
  }
  await octo.ui.removePanelRow('batch-download').catch(() => {});
  await octo.ui.removePanelRow('save-folder').catch(() => {});
  await octo.ui.removePanelRow('save-video').catch(() => {});
});

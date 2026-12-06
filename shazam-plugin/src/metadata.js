import { withTimeout, slog } from './logger.js';
import { bestPostUrl, postKindOf, authorFromPostUrl, isPostUrl } from './post-url.js';
import { EXTRACT_PAGE_META } from './page-scripts.js';

function isGenericMusic(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length < 2) return true;
  return /^(original sound|original audio|оригинальный звук|оригінальний звук|оригинальное аудио|оригінальне аудіо|звук пользователя|sonido original|som original|son original|originalton|suono originale|origineel geluid|oryginalny dźwięk|orijinal ses|मूल ध्वनि|オリジナル楽曲|원본 사운드|原声)/i.test(
    text,
  );
}

export async function tryGetMetadata() {
  let media = null;
  try {
    media = await withTimeout(octo.page.getMediaInfo(), 8000, null, 'getMediaInfo');
  } catch (error) {
    slog('metadata:getMediaInfo-error', String((error && error.message) || error));
  }
  const directMusic = String((media && media.music) || '')
    .replace(/\s+/g, ' ')
    .trim();
  const directMusicReady = Boolean(directMusic && !isGenericMusic(directMusic));
  const directPoster = String((media && media.poster) || '');
  let author = String((media && media.author) || '').replace(/^@/, '');
  let pageUrl = bestPostUrl(media && media.url, media && media.videoUrl) || '';

  // На части карточек getMediaInfo() отдаёт трек, но не автора или обложку:
  // TikTok подгружает их в DOM позже. Не выходим сразу с пустыми полями, а
  // добираем их из активной карточки. Если музыки в media нет, DOM нужен
  // в любом случае.
  let domMeta = null;
  if (!directMusicReady || !author || !isPostUrl(pageUrl) || !directPoster) {
    domMeta = await withTimeout(
      octo.page.run(EXTRACT_PAGE_META),
      8000,
      null,
      'extractPageMeta',
    );
    if (!author) author = String((domMeta && domMeta.author) || '').replace(/^@/, '');
    if (!isPostUrl(pageUrl)) {
      pageUrl = bestPostUrl((domMeta && domMeta.url) || (media && media.url), media && media.videoUrl) || pageUrl;
    }
  }
  if (!author) author = authorFromPostUrl(pageUrl);
  const art = String(directPoster || (domMeta && domMeta.poster) || '');

  if (directMusicReady) {
    const postKind = postKindOf(pageUrl);
    return {
      music: directMusic,
      author,
      url: pageUrl,
      art,
      postKind,
      isLive: postKind === 'live',
    };
  }

  // Fallback: на фото-постах и отдельных шаблонах TikTok getMediaInfo() может
  // не увидеть трек — читаем метадату из активной карточки в DOM (независимо от звука/паузы).
  const domMusic = String((domMeta && domMeta.music) || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (domMusic && !isGenericMusic(domMusic)) {
    const postKind = postKindOf(pageUrl);
    return {
      music: domMusic,
      author,
      url: pageUrl,
      art,
      postKind,
      isLive: postKind === 'live',
    };
  }
  return null;
}

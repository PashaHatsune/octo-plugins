// Разбор ссылок TikTok и типа публикации.

export function postIdOf(raw) {
  const match = /\/(?:video|photo|live)\/(\d{6,})/i.exec(String(raw || ''));
  return match ? match[1] : '';
}

export function authorFromPostUrl(raw) {
  try {
    const path = new URL(String(raw || '')).pathname;
    const match = /^\/@([^/]+)/.exec(path);
    if (!match) return '';
    return decodeURIComponent(match[1])
      .replace(/^@/, '')
      .replace(/[^A-Za-z0-9._]/g, '')
      .slice(0, 60);
  } catch {
    return '';
  }
}

export function isPostUrl(raw) {
  return /\/(?:video|photo|live)(?:\/|\?|#|$)/i.test(String(raw || ''));
}

export function pageKey(raw) {
  try {
    const url = new URL(String(raw || ''));
    return `${url.host}${url.pathname}`.replace(/\/+$/, '');
  } catch {
    return String(raw || '');
  }
}

// Тип исходного поста для истории. В CAPTURE_START `kind` — это тег элемента
// (video/audio), а не тип публикации; фото и эфиры определяем по URL страницы.
export function postKindOf(rawUrl, fallback = 'video') {
  const value = String(rawUrl || '');
  if (/\/live(?:\/|\?|$)/i.test(value)) return 'live';
  if (/\/photo\//i.test(value)) return 'photo';
  if (fallback === 'photo' || fallback === 'live') return fallback;
  return 'video';
}

// Для ленты media.url — это /foryou, а не пост. Если URL страницы уже
// указывает на фото/эфир, он важнее; иначе берём построенную ссылку на ролик.
export function bestPostUrl(rawPageUrl, rawFallbackUrl) {
  const page = String(rawPageUrl || '');
  const fallback = String(rawFallbackUrl || '');
  return postKindOf(page) === 'video' ? fallback || page : page;
}

export function isTikTokUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    return url.protocol === 'https:' && /(^|\.)tiktok\.com$/i.test(url.hostname);
  } catch {
    return false;
  }
}

// Адаптация идеи diepvantien/TikTok-Original-Video-Downloader (MIT) для Octo.
// Отличия: нет innerHTML/window.open/download/mass scan; один явный клик;
// tikwm используется только как API резолвера, загрузка идёт через Octo
// `octo.downloads.add()` с TikTok/CDN-ссылкой `data.play`, а не `wmplay`.

const TIKWM_API = 'https://tikwm.com/api/';
const TIKTOK_HOST = /(^|\.)tiktok\.com$/i;
const TIKTOK_CDN = /(^|\.)tiktokcdn(-[a-z0-9]+)?\.com$/i;

const FIND_CURRENT = `
var current = String(document.URL || '');
var pageMatch = /\\/video\\/(\\d+)/.exec(current);
var videoId = pageMatch ? pageMatch[1] : '';
var author = '';
var layer = document.querySelector('[data-e2e="anchoring-description-layer"]');
if (layer && layer.textContent) {
  author = layer.textContent.replace(/\\s+/g, ' ').trim().split(' ')[0]
    .replace(/[^A-Za-z0-9._]/g, '').slice(0, 60);
}
if (!videoId) {
  var wrappers = document.querySelectorAll('[id^="xgwrapper-0-"]');
  for (var i = 0; i < wrappers.length; i += 1) {
    var match = /^xgwrapper-0-(\\d+)$/.exec(wrappers[i].id || '');
    if (match) { videoId = match[1]; break; }
  }
}
if (!videoId) {
  var links = document.querySelectorAll('a[href*="/video/"]');
  for (var j = 0; j < links.length; j += 1) {
    var href = links[j].getAttribute('href') || '';
    var linkMatch = /\\/video\\/(\\d+)/.exec(href);
    if (linkMatch) { videoId = linkMatch[1]; break; }
  }
}
var pageUrl = current;
if (videoId && author && !/\\/@[^/]+\\/video\\//.test(current)) {
  pageUrl = 'https://www.tiktok.com/@' + author + '/video/' + videoId;
} else if (videoId && !/\\/video\\/\\d+/.test(current)) {
  pageUrl = 'https://www.tiktok.com/video/' + videoId;
}
return { videoId, author, pageUrl, page: current };
`;

function isTikTokMediaUrl(raw) {
  try {
    const url = new URL(String(raw || ''));
    return (
      url.protocol === 'https:' && (TIKTOK_HOST.test(url.hostname) || TIKTOK_CDN.test(url.hostname))
    );
  } catch {
    return false;
  }
}

async function findCurrent() {
  try {
    const info = await octo.page.run(FIND_CURRENT);
    return info && typeof info === 'object' ? info : null;
  } catch (error) {
    await octo.notify(`Не удалось прочитать ролик: ${error.message}`);
    return null;
  }
}

async function resolveNoWatermark(pageUrl) {
  const response = await octo.net.fetch(`${TIKWM_API}?url=${encodeURIComponent(pageUrl)}`, {
    method: 'GET',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`tikwm HTTP ${response.status}`);
  const parsed = JSON.parse(response.text);
  if (!parsed || parsed.code !== 0 || !parsed.data) {
    throw new Error((parsed && parsed.msg) || 'tikwm не нашёл ролик');
  }
  // `play` = без водяного знака TikTok, `wmplay` = с водяным знаком. Берём только `play`.
  const play = String(parsed.data.play || '').trim();
  if (!isTikTokMediaUrl(play)) {
    throw new Error('no-watermark CDN-ссылка недоступна или ведёт не на TikTok/CDN');
  }
  return play;
}

async function saveCurrent() {
  const info = await findCurrent();
  if (!info || !info.videoId) {
    await octo.notify('Не найден текущий ролик TikTok');
    return;
  }
  try {
    await octo.ui.overlay.show({ text: '🔎 Ищу no-watermark ссылку…', timeoutMs: 5000 });
    const play = await resolveNoWatermark(info.pageUrl);
    try {
      await octo.downloads.add(play);
      await octo.ui.overlay.show({
        text: '🎬 Загрузка без TikTok-watermark запущена',
        timeoutMs: 4000,
      });
    } catch (error) {
      await octo.clipboard.write(play).catch(() => {});
      await octo.notify(`Загрузка не стартовала, ссылка скопирована: ${error.message}`);
    }
  } catch (error) {
    await octo.notify(`No-watermark не получилось: ${error.message}`);
  }
}

octo.onActivate(async () => {
  await octo.ui.panelRow({
    id: 'save-no-watermark',
    label: '💾 Скачать без TikTok-watermark',
    description: 'Один ролик, явный клик. Не удаляет водяной знак автора.',
    run: saveCurrent,
  });
});

octo.onDeactivate(async () => {
  await Promise.allSettled([octo.ui.removePanelRow('save-no-watermark').catch(() => {})]);
});

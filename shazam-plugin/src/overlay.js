import { withTimeout } from './logger.js';

export function showProgress(id, _text, _subtext, progress) {
  // Во время распознавания показываем только компактный индикатор справа
  // сверху. Этапы («слушаю», «проверяю») больше не пишем: они дублируются
  // визуально и мешают смотреть видео.
  return withTimeout(
    octo.ui.overlay.show({
      id,
      text: '◉',
      subtext: '',
      progress: Math.max(0, Math.min(100, Math.round(Number(progress) || 0))),
      position: 'top-right',
      timeoutMs: 0,
    }),
    5000,
    null,
    'overlay.progress',
  ).catch(() => null);
}

export function showResult(id, text, subtext, tone) {
  return withTimeout(
    octo.ui.overlay.show({
      id,
      text: String(text || '').slice(0, 200),
      subtext: String(subtext || '').slice(0, 120),
      tone,
      progress: tone === 'success' ? 100 : undefined,
      position: 'top',
      timeoutMs: tone === 'success' ? 7000 : 6000,
    }),
    5000,
    null,
    'overlay.result',
  )
    .then((result) => result || octo.ui.overlay.hide(id).catch(() => null))
    .catch(async () => {
      // Если результат не удалось показать (лимит/ошибка хоста), индикатор
      // прогресса с timeoutMs:0 иначе останется висеть навсегда.
      await octo.ui.overlay.hide(id).catch(() => null);
      return null;
    });
}

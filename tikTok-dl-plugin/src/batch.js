'use strict';

const coverCache = new Map();
const coverRequested = new Set();

const state = {
  items: [],
  downloaded: {},
  source: '',
  selected: new Set(),
  phase: 'idle',
  query: '',
  filter: 'all',
  done: 0,
  total: 0,
  failed: 0,
  bytes: 0,
};

function setProgress(value) {
  if (els.progress) els.progress.style.width = value;
}

const els = {
  summary: document.getElementById('summary'),
  source: document.getElementById('source'),
  query: document.getElementById('query'),
  filter: document.getElementById('filter'),
  limit: document.getElementById('limit'),
  stopCollect: document.getElementById('stop-collect'),
  cancelCurrent: document.getElementById('cancel-current'),
  stats: document.getElementById('stats'),
  selectAll: document.getElementById('select-all'),
  clearAll: document.getElementById('clear-all'),
  download: document.getElementById('download'),
  status: document.getElementById('status'),
  progress: document.getElementById('progress-bar'),
  grid: document.getElementById('grid'),
  empty: document.getElementById('empty'),
  recollect: document.getElementById('recollect'),
  close: document.getElementById('close'),
};

function send(data) {
  try {
    return globalThis.octoPanel.postMessage(data).catch(() => null);
  } catch {
    return Promise.resolve(null);
  }
}

function requestCover(img) {
  const url = String(img.getAttribute('data-cover') || '');
  if (!url) return;
  if (coverCache.has(url)) {
    img.src = coverCache.get(url);
    img.classList.remove('loading');
    return;
  }
  if (coverRequested.has(url)) return;
  coverRequested.add(url);
  img.classList.add('loading');
  send({ type: 'cover', url });
}

const coverObserver =
  typeof IntersectionObserver === 'function'
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            if (entry.isIntersecting) {
              coverObserver.unobserve(entry.target);
              requestCover(entry.target);
            }
          }
        },
        { root: els.grid, rootMargin: '160px' },
      )
    : null;

function observeCovers() {
  for (const img of els.grid.querySelectorAll('img[data-cover]')) {
    const url = String(img.getAttribute('data-cover') || '');
    if (!url) continue;
    if (coverCache.has(url)) {
      img.src = coverCache.get(url);
      img.classList.remove('loading');
    } else if (coverObserver) {
      coverObserver.observe(img);
    } else {
      requestCover(img);
    }
  }
}

function handleCover(data) {
  const url = String(data.url || '');
  const value = String(data.data || '');
  if (!url || !/^data:image\//i.test(value)) return;
  coverCache.set(url, value);
  for (const img of els.grid.querySelectorAll('img[data-cover]')) {
    if (String(img.getAttribute('data-cover') || '') === url) {
      img.src = value;
      img.classList.remove('loading');
    }
  }
}

function handleCoverError(data) {
  const url = String(data.url || '');
  for (const img of els.grid.querySelectorAll('img[data-cover]')) {
    if (String(img.getAttribute('data-cover') || '') === url) {
      img.classList.remove('loading');
      img.classList.add('cover-error');
    }
  }
}

function escapeHtml(value) {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function kindLabel(item) {
  return item.kind === 'photo' ? '🖼 Фото' : '🎬 Видео';
}

function itemMatches(item) {
  if (state.filter !== 'all' && item.kind !== state.filter) return false;
  const q = state.query.trim().toLowerCase();
  if (!q) return true;
  return `${item.author || ''} ${item.id || ''} ${item.desc || ''}`.toLowerCase().includes(q);
}

function visibleItems() {
  return state.items.filter(itemMatches);
}

function selectableItems() {
  return visibleItems().filter((item) => !state.downloaded[item.id]);
}


function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} Б`;
  if (value < 1048576) return `${(value / 1024).toFixed(1)} КБ`;
  if (value < 1073741824) return `${(value / 1048576).toFixed(1)} МБ`;
  return `${(value / 1073741824).toFixed(2)} ГБ`;
}

function renderStats() {
  if (!els.stats) return;
  const downloaded = Object.keys(state.downloaded || {}).length;
  if (state.phase === 'download' || state.phase === 'done') {
    const remaining = Math.max(0, state.total - state.done);
    els.stats.textContent = `Готово ${state.done} · ошибок ${state.failed} · осталось ${remaining} · ${formatBytes(state.bytes)}`;
  } else if (state.items.length) {
    els.stats.textContent = `Постов ${state.items.length} · уже скачано ${downloaded}`;
  } else {
    els.stats.textContent = '';
  }
}

function updateActions() {
  const visible = visibleItems();
  const selectable = selectableItems();
  const selectedVisible = visible.filter((item) => state.selected.has(item.id));
  els.download.disabled = state.phase === 'collect' || state.phase === 'download' || state.selected.size === 0;
  els.download.textContent = state.selected.size
    ? `Скачать выбранное (${state.selected.size})`
    : 'Скачать выбранное';
  els.selectAll.disabled = !selectable.length || state.phase === 'collect' || state.phase === 'download';
  els.clearAll.disabled = !selectedVisible.length || state.phase === 'collect' || state.phase === 'download';
  els.recollect.disabled = state.phase === 'collect' || state.phase === 'download';
  if (els.stopCollect) els.stopCollect.disabled = state.phase !== 'collect';
  if (els.limit) els.limit.disabled = state.phase === 'collect' || state.phase === 'download';
  if (els.cancelCurrent) els.cancelCurrent.disabled = state.phase !== 'download';
  renderStats();
}

function setStatus(text, isError) {
  els.status.textContent = text || '';
  els.status.classList.toggle('error', Boolean(isError));
}

function render() {
  const visible = visibleItems();
  els.grid.innerHTML = visible
    .map((item) => {
      const selected = state.selected.has(item.id);
      const downloaded = Boolean(state.downloaded[item.id]);
      const rawCover = String(item.cover || '');
      const directCover = /^data:image\//i.test(rawCover) ? rawCover : '';
      const remoteCover = /^https:\/\//i.test(rawCover) ? rawCover : '';
      const coverSrc = directCover
        ? `src="${escapeHtml(directCover)}"`
        : 'src="data:image/gif;base64,R0lGODlhAQABAAAAACw="';
      const coverAttr = remoteCover ? ` data-cover="${escapeHtml(remoteCover)}"` : '';
      return `<article class="card${selected ? ' selected' : ''}${downloaded ? ' downloaded' : ''}" data-id="${escapeHtml(item.id)}">
        <label class="check" title="${downloaded ? 'Уже скачано' : 'Выбрать'}">
          <input type="checkbox" ${selected ? 'checked' : ''} ${downloaded ? 'disabled' : ''} data-check="${escapeHtml(item.id)}" />
        </label>
        <div class="thumb">
          ${directCover || remoteCover ? `<img loading="lazy" ${coverSrc}${coverAttr} alt="" referrerpolicy="no-referrer" />` : ''}
          <span class="badge">${kindLabel(item)}</span>
          ${downloaded ? '<span class="done">скачано</span>' : ''}
        </div>
        <div class="meta">
          <div class="author">${escapeHtml(item.author ? `@${item.author}` : 'TikTok')}</div>
          <div class="id">${escapeHtml(item.id)}</div>
          ${item.desc ? `<p class="desc">${escapeHtml(item.desc)}</p>` : ''}
        </div>
      </article>`;
    })
    .join('');
  els.grid.hidden = !visible.length;
  els.empty.hidden = Boolean(visible.length);
  if (!visible.length) {
    els.empty.textContent = state.items.length
      ? 'По фильтру ничего не найдено.'
      : state.phase === 'collect'
        ? 'Собираю посты и прокручиваю страницу…'
        : 'Открой профиль TikTok → «Лайкнутые», «Избранное» или коллекцию, затем нажми «Собрать заново».';
  }
  els.source.textContent = state.source ? `Источник: ${state.source}` : 'Источник: текущая вкладка';
  updateActions();
  observeCovers();
}

function setPhase(phase, text, isError) {
  state.phase = phase;
  if (text) setStatus(text, isError);
  updateActions();
}

function handleStatus(data) {
  if (data.phase) state.phase = data.phase;
  if (data.source) state.source = String(data.source);
  if (data.count !== undefined) {
    els.summary.textContent = `Собрано: ${Number(data.count) || 0}`;
  }
  if (data.phase === 'collect') {
    els.summary.textContent = data.text || 'Собираю посты…';
    setProgress('8%');
  } else if (data.phase === 'idle') {
    els.summary.textContent = 'Пакетное скачивание';
    setProgress('0');
  }
  setStatus(data.text || '', false);
  render();
}

function handleProgress(data) {
  if (data.phase === 'collect') {
    state.source = data.source || state.source;
    els.summary.textContent = `Собрано: ${Number(data.count) || 0}`;
    setProgress(`${Math.min(72, 8 + (Number(data.round) || 0) * 2)}%`);
    setStatus(`Прокручиваю страницу… найдено ${Number(data.count) || 0}`);
  } else if (data.phase === 'download') {
    state.done = Number(data.done) || 0;
    state.total = Number(data.total) || 0;
    state.failed = Number(data.failed) || 0;
    state.bytes = Number(data.bytes) || state.bytes || 0;
    const percent = state.total ? Math.round((state.done / state.total) * 100) : 0;
    setProgress(`${percent}%`);
    els.summary.textContent = `Скачано ${state.done} из ${state.total}${state.failed ? ` · ошибок ${state.failed}` : ''}`;
    setStatus(`Текущий: ${data.current || '—'}`);
  }
  updateActions();
}

function handleReady(data) {
  state.items = Array.isArray(data.items) ? data.items : [];
  state.downloaded = data.downloaded && typeof data.downloaded === 'object' ? data.downloaded : {};
  state.source = String(data.source || '');
  state.selected = new Set(
    [...state.selected].filter(
      (id) => state.items.some((item) => item.id === id) && !state.downloaded[id],
    ),
  );
  state.phase = 'ready';
  state.done = 0;
  state.total = 0;
  state.failed = 0;
  state.bytes = 0;
  setProgress('100%');
  els.summary.textContent = `Найдено ${state.items.length} постов${state.source ? ` · ${state.source}` : ''}`;
  setStatus(state.items.length ? 'Выбери нужные и нажми «Скачать выбранное».' : 'Посты не найдены.');
  render();
}

function handleThrottle(data) {
  const waitSec = Math.max(1, Math.ceil((Number(data && data.waitMs) || 0) / 1000));
  const done = Number(data && data.done) || state.done || 0;
  const total = Number(data && data.total) || state.total || 0;
  state.phase = 'download';
  els.summary.textContent = `Скачано ${done} из ${total} · пауза`;
  setStatus(
    data && data.burst
      ? `Пауза ${waitSec} с, чтобы TikTok не принял пачку за флуд`
      : `Пауза ${waitSec} с перед следующим роликом`,
  );
  updateActions();
}

function handleDone(data) {
  state.phase = 'done';
  state.done = Number(data.done) || state.done;
  state.total = Number(data.total) || state.total;
  state.failed = Number(data.failed) || 0;
  state.bytes = Number(data.bytes) || state.bytes || 0;
  setProgress('100%');
  const text = `Готово: ${state.done} из ${state.total}${state.failed ? ` · ошибок ${state.failed}` : ''}`;
  els.summary.textContent = text;
  setStatus(text, state.failed > 0);
  updateActions();
}

function handleError(data) {
  state.phase = 'idle';
  els.summary.textContent = 'Пакетное скачивание';
  setStatus(String(data.text || 'Ошибка'), true);
  setProgress('0');
  updateActions();
}

function onMessage(data) {
  if (!data || typeof data !== 'object') return;
  const type = String(data.type || '');
  if (type === 'status') handleStatus(data);
  else if (type === 'progress') handleProgress(data);
  else if (type === 'ready') handleReady(data);
  else if (type === 'started') {
    state.phase = 'download';
    state.total = Number(data.total) || 0;
    state.done = 0;
    state.failed = 0;
    setProgress('0');
    setStatus(
      `Скачиваю ${state.total} постов…${data.folder ? ` · папка: ${data.folder}` : ''}`,
    );
    updateActions();
  } else if (type === 'throttle') handleThrottle(data);
  else if (type === 'cover') handleCover(data);
  else if (type === 'cover-error') handleCoverError(data);
  else if (type === 'done') handleDone(data);
  else if (type === 'error') handleError(data);
}

els.query.addEventListener('input', () => {
  state.query = els.query.value || '';
  render();
});
els.filter.addEventListener('change', () => {
  state.filter = els.filter.value || 'all';
  render();
});
els.selectAll.addEventListener('click', () => {
  for (const item of selectableItems()) state.selected.add(item.id);
  render();
});
els.clearAll.addEventListener('click', () => {
  state.selected.clear();
  render();
});
els.download.addEventListener('click', () => {
  if (!state.selected.size) return;
  send({ type: 'download', ids: [...state.selected] });
});
els.stopCollect.addEventListener('click', () => send({ type: 'stop-collect' }));
els.cancelCurrent.addEventListener('click', () => send({ type: 'cancel-current' }));
els.recollect.addEventListener('click', () => {
  state.selected.clear();
  state.items = [];
  state.downloaded = {};
  state.phase = 'collect';
  els.summary.textContent = 'Собираю посты…';
  setProgress('8%');
  setStatus('Прокручиваю страницу…');
  render();
  send({ type: 'collect', limit: Number(els.limit && els.limit.value) || 0 });
});
els.close.addEventListener('click', () => send({ type: 'close' }));
els.grid.addEventListener('change', (event) => {
  const input = event.target.closest('input[data-check]');
  if (!input) return;
  const id = input.getAttribute('data-check');
  if (!id) return;
  if (input.checked) state.selected.add(id);
  else state.selected.delete(id);
  render();
});
els.grid.addEventListener('click', (event) => {
  if (event.target.closest('input,button,label,a')) return;
  const card = event.target.closest('.card[data-id]');
  if (!card) return;
  const id = card.getAttribute('data-id');
  if (!id || state.downloaded[id]) return;
  if (state.selected.has(id)) state.selected.delete(id);
  else state.selected.add(id);
  render();
});

globalThis.octoPanel.onMessage(onMessage);
render();
send({ type: 'ready' });

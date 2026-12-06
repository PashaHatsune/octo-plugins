'use strict';

const state = {
  groups: [],
  allowDelete: false,
  total: 0,
  settings: null,
  selectMode: false,
  selected: new Set(),
  sort: 'recent',
  favoritesOnly: false,
  hideFailed: false,
};

const expanded = new Set();
const artCache = new Map();
const artNodes = new Map();
const artRequested = new Set();

const els = {
  summary: document.getElementById('summary'),
  list: document.getElementById('list'),
  empty: document.getElementById('empty'),
  query: document.getElementById('query'),
  refresh: document.getElementById('refresh'),
  clearAll: document.getElementById('clear-all'),
  selectMode: document.getElementById('select-mode'),
  selection: document.getElementById('selection'),
  selectionCount: document.getElementById('selection-count'),
  selectAll: document.getElementById('select-all'),
  deleteSelected: document.getElementById('delete-selected'),
  cancelSelect: document.getElementById('cancel-select'),
  tabs: Array.from(document.querySelectorAll('[data-tab]')),
  historyView: document.getElementById('history-view'),
  statsView: document.getElementById('stats-view'),
  settingsView: document.getElementById('settings-view'),
  sort: document.getElementById('sort'),
  favoritesFilter: document.getElementById('favorites-filter'),
  failedFilter: document.querySelector('[data-filter="failed"]'),
  statsCards: document.getElementById('stats-cards'),
  statsArtists: document.getElementById('stats-artists'),
  statsTracks: document.getElementById('stats-tracks'),
  statsTypes: document.getElementById('stats-types'),
  statsDays: document.getElementById('stats-days'),
  settingsForm: document.getElementById('settings-form'),
  setRecord: document.getElementById('set-record'),
  setLanguage: document.getElementById('set-language'),
  setAutoCopy: document.getElementById('set-auto-copy'),
  setPreferMetadata: document.getElementById('set-prefer-metadata'),
  setAllowDelete: document.getElementById('set-allow-delete'),
  setHideFailed: document.getElementById('set-hide-failed'),
  setHotkey: document.getElementById('set-hotkey'),
  changeHotkey: document.getElementById('change-hotkey'),
  exportCsv: document.getElementById('export-csv'),
  settingsStatus: document.getElementById('settings-status'),
  filters: Array.from(document.querySelectorAll('[data-filter]')),
};

let query = '';
let filter = 'all';
let activeTab = 'history';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function plural(count, one, few, many) {
  const n = Math.abs(Number(count) || 0) % 100;
  const n1 = n % 10;
  if (n > 10 && n < 20) return many;
  if (n1 > 1 && n1 < 5) return few;
  if (n1 === 1) return one;
  return many;
}

function formatDate(timestamp) {
  const value = Number(timestamp) || 0;
  if (!value) return 'дата неизвестна';
  try {
    return new Date(value).toLocaleString('ru-RU', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return new Date(value).toLocaleString();
  }
}

function postKindLabel(kind) {
  if (kind === 'photo') return 'Фото';
  if (kind === 'live') return 'Эфир';
  return 'Видео';
}

function postKindClass(kind) {
  if (kind === 'photo') return 'badge photo';
  if (kind === 'live') return 'badge live';
  return 'badge';
}

function sourceLabel(source) {
  if (source === 'meta') return 'метаданные TikTok';
  return 'Shazam';
}

function visibleOccurrences(group) {
  if (filter === 'failed') return group.failed ? group.occurrences : [];
  if (filter === 'all') return group.occurrences;
  return group.occurrences.filter((item) => item.postKind === filter);
}

function normalizeSearch(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/ё/g, 'е')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function currentQuery() {
  return normalizeSearch(els.query ? els.query.value : query);
}

function matches(group) {
  const occurrences = visibleOccurrences(group);
  if (!occurrences.length) return false;
  if (state.favoritesOnly && !group.favorite) return false;
  const needle = currentQuery();
  if (!needle) return true;
  const haystack = normalizeSearch(
    [
      group.line,
      group.author,
      group.note,
      group.reason,
      ...(Array.isArray(group.tags) ? group.tags : []),
      ...occurrences.flatMap((item) => [
        item.author,
        item.url,
        item.postKind,
        item.reason,
        sourceLabel(item.source),
        item.note,
        ...(Array.isArray(item.tags) ? item.tags : []),
      ]),
    ].join(' '),
  );
  return haystack.includes(needle);
}

function visibleGroups() {
  const groups = state.groups.filter(matches);
  const sort = state.sort;
  groups.sort((a, b) => {
    if (sort === 'oldest') return (a.lastAt || 0) - (b.lastAt || 0);
    if (sort === 'title') return String(a.line || '').localeCompare(String(b.line || ''), 'ru');
    if (sort === 'author') return authorSummary(a).localeCompare(authorSummary(b), 'ru');
    if (sort === 'count') return (b.count || 0) - (a.count || 0) || (b.lastAt || 0) - (a.lastAt || 0);
    if (sort === 'favorite') {
      return Number(Boolean(b.favorite)) - Number(Boolean(a.favorite)) || (b.lastAt || 0) - (a.lastAt || 0);
    }
    return (b.lastAt || 0) - (a.lastAt || 0);
  });
  return groups;
}

function send(data) {
  return globalThis.octoPanel.postMessage(data).catch(() => null);
}

function setArt(node, data) {
  if (!node || !data) return;
  node.img.addEventListener(
    'error',
    () => {
      node.img.hidden = true;
      node.img.removeAttribute('src');
    },
    { once: true },
  );
  node.img.src = data;
  node.img.hidden = false;
}

function requestArt(key, url) {
  if (!url || artRequested.has(url)) return;
  const cached = artCache.get(url);
  if (cached) {
    const node = artNodes.get(key);
    if (node) setArt(node, cached);
    return;
  }
  artRequested.add(url);
  send({ type: 'request-art', key, url });
}

function actionButton(label, action, dataset, extraClass) {
  const button = el('button', `mini${extraClass ? ` ${extraClass}` : ''}`, label);
  button.type = 'button';
  button.dataset.act = action;
  for (const [key, value] of Object.entries(dataset || {})) {
    if (value !== undefined && value !== null && value !== '') button.dataset[key] = String(value);
  }
  return button;
}

function authorFromUrl(raw) {
  try {
    const match = /^\/@([^/]+)/.exec(new URL(String(raw || '')).pathname);
    return match ? decodeURIComponent(match[1]).replace(/^@/, '') : '';
  } catch {
    return '';
  }
}

function itemAuthor(item) {
  return String(item.author || '').replace(/^@/, '').trim() || authorFromUrl(item.url);
}

function authorLabel(item) {
  const author = itemAuthor(item);
  if (author) return `@${author}`;
  const postId = String(item.postId || '');
  if (postId) return `Ролик ${postId.slice(0, 10)}…`;
  return item.url ? 'Ссылка на ролик' : 'Ссылка не сохранена';
}

function authorSummary(group) {
  const authors = Array.isArray(group.authors)
    ? group.authors.filter(Boolean)
    : group.author
      ? [group.author]
      : [];
  if (!authors.length && Array.isArray(group.occurrences)) {
    for (const item of group.occurrences) {
      const author = itemAuthor(item);
      if (author && !authors.includes(author)) authors.push(author);
    }
  }
  if (!authors.length) return '';
  const shown = authors.slice(0, 2).map((author) => `@${author}`).join(', ');
  return authors.length > 2 ? `${shown} +${authors.length - 2}` : shown;
}

function renderOccurrence(item) {
  const row = el('div', 'occ');
  const badge = item.failed
    ? el('span', 'badge failed', 'Неудача')
    : el('span', postKindClass(item.postKind), postKindLabel(item.postKind));
  const main = el('div', 'occ-main');
  const line = el('p', 'occ-line', authorLabel(item));
  const meta = el(
    'p',
    'occ-meta',
    `${formatDate(item.at)} · ${sourceLabel(item.source)}${item.url ? '' : ' · ссылка не сохранена'}`,
  );
  main.append(line);
  if (item.failed && item.reason) main.append(el('p', 'occ-fail', item.reason));
  main.append(meta);

  const actions = el('div', 'occ-actions');
  if (item.url) {
    actions.append(
      actionButton('Открыть', 'open-post', { url: item.url }),
      actionButton('Ссылка', 'copy', { text: item.url }),
    );
  }
  if (state.allowDelete) {
    actions.append(actionButton('Удалить', 'delete', { ids: item.id }, 'danger'));
  }

  row.append(badge, main, actions);
  return row;
}

function renderGroup(group) {
  const occurrences = visibleOccurrences(group);
  const card = el(
    'article',
    `track${expanded.has(group.key) ? ' is-open' : ''}${state.selected.has(group.key) ? ' is-selected' : ''}${group.failed ? ' is-failed' : ''}`,
  );

  const head = el('button', 'track-head');
  head.type = 'button';
  head.dataset.toggle = group.key;
  head.setAttribute('aria-expanded', expanded.has(group.key) ? 'true' : 'false');

  if (state.selectMode && state.allowDelete) {
    const box = el('input', 'select-box');
    box.type = 'checkbox';
    box.checked = state.selected.has(group.key);
    box.setAttribute('aria-label', `Выбрать трек ${group.line}`);
    box.addEventListener('click', (event) => event.stopPropagation());
    box.addEventListener('change', () => {
      if (box.checked) state.selected.add(group.key);
      else state.selected.delete(group.key);
      render();
    });
    head.append(box);
  }

  const art = el('div', 'art');
  const placeholder = el('span', '', '♪');
  const img = el('img');
  img.alt = '';
  img.hidden = true;
  art.append(placeholder, img);
  const node = { img, url: group.artUrl };
  artNodes.set(group.key, node);
  if (group.artUrl) {
    const cached = artCache.get(group.artUrl);
    if (cached) setArt(node, cached);
    else requestArt(group.key, group.artUrl);
  }

  const info = el('div', 'track-info');
  const line = el('h2', 'track-line', group.line);
  const metaText = [
    group.failed ? '✕ неудача' : group.favorite ? '★ избранное' : '',
    group.failed ? group.reason || 'причина не записана' : authorSummary(group),
    `${occurrences.length} ${plural(occurrences.length, 'запись', 'записи', 'записей')}`,
    formatDate(group.lastAt),
  ]
    .filter(Boolean)
    .join(' · ');
  info.append(line, el('p', 'track-meta', metaText));
  if (Array.isArray(group.tags) && group.tags.length) {
    info.append(el('p', 'track-tags', group.tags.map((tag) => `#${tag}`).join('  ')));
  }
  if (group.note) info.append(el('p', 'track-note', group.note));

  const count = el('span', 'track-count', String(occurrences.length));
  if (group.favorite) count.classList.add('is-favorite');
  const chevron = el('span', 'chevron', '›');
  chevron.setAttribute('aria-hidden', 'true');
  head.append(art, info, count, chevron);

  const body = el('div', 'track-body');
  body.hidden = !expanded.has(group.key);

  const actions = el('div', 'track-actions');
  if (group.failed) {
    actions.append(
      actionButton('Скопировать причину', 'copy', {
        text: group.reason || 'Не распознано',
      }),
    );
  } else {
    if (group.shazamUrl) {
      actions.append(actionButton('Открыть в Shazam', 'open-shazam', { url: group.shazamUrl }));
    }
    actions.append(
      actionButton(group.favorite ? '★ Убрать из избранного' : '☆ В избранное', 'favorite', {
        key: group.key,
        favorite: group.favorite ? '0' : '1',
      }),
      actionButton('Теги', 'edit-tags', { key: group.key, tags: (group.tags || []).join(',') }),
      actionButton('Заметка', 'edit-note', { key: group.key, note: group.note || '' }),
      actionButton('Найти в TikTok', 'search-tiktok', { line: group.line }),
      actionButton('Скопировать название', 'copy', { text: group.line }),
    );
  }
  if (state.allowDelete && !state.selectMode) {
    actions.append(
      actionButton(
        'Удалить трек',
        'delete',
        { ids: group.occurrences.map((item) => item.id).join(',') },
        'danger',
      ),
    );
  }

  const list = el('div', 'occ-list');
  for (const item of occurrences) list.append(renderOccurrence(item));
  body.append(actions, list);
  card.append(head, body);
  return card;
}

function render() {
  const visible = visibleGroups();
  const records = visible.reduce((sum, group) => sum + visibleOccurrences(group).length, 0);
  const failedVisible = visible.filter((group) => group.failed).length;
  const successVisible = visible.length - failedVisible;
  els.summary.textContent = state.total
    ? `${successVisible} ${plural(successVisible, 'трек', 'трека', 'треков')}${
        failedVisible
          ? ` · ${failedVisible} ${plural(failedVisible, 'неудача', 'неудачи', 'неудач')}`
          : ''
      } · ${records} ${plural(records, 'запись', 'записи', 'записей')}`
    : 'Пока пусто';
  els.clearAll.hidden = !state.allowDelete || !state.total || state.selectMode;
  els.selectMode.hidden = !state.allowDelete || !state.total;
  els.selectMode.textContent = state.selectMode ? 'Готово' : 'Выбрать';
  if (els.failedFilter) els.failedFilter.hidden = state.hideFailed;
  els.selection.hidden = !state.selectMode;
  els.selectionCount.textContent = `Выбрано: ${state.selected.size}`;
  els.deleteSelected.disabled = state.selected.size === 0;
  const visibleKeys = visible.map((group) => group.key);
  const allSelected =
    visibleKeys.length > 0 && visibleKeys.every((key) => state.selected.has(key));
  els.selectAll.textContent = allSelected ? 'Снять выбор' : 'Выбрать все';
  els.empty.hidden = visible.length > 0;
  els.empty.textContent = state.total
    ? 'Ничего не найдено. Попробуйте другой запрос или фильтр.'
    : 'История пока пуста. Распознайте первый трек — он появится здесь.';
  els.list.replaceChildren();
  artNodes.clear();

  if (!visible.length) return;
  const fragment = document.createDocumentFragment();
  for (const group of visible) fragment.append(renderGroup(group));
  els.list.append(fragment);
}

function statRow(text, value) {
  const row = el('div', 'stat-row');
  row.append(el('span', 'stat-label', text), el('span', 'stat-value', String(value)));
  return row;
}

function renderStats() {
  if (!els.statsCards) return;
  const groups = state.groups;
  const successGroups = groups.filter((group) => !group.failed);
  const failedAttempts = groups
    .filter((group) => group.failed)
    .reduce((sum, group) => sum + Number(group.count || 0), 0);
  const occurrences = successGroups.flatMap((group) => group.occurrences || []);
  const artists = new Map();
  for (const item of occurrences) {
    const author = itemAuthor(item);
    if (author) artists.set(author, (artists.get(author) || 0) + 1);
  }
  const topArtists = [...artists.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 8);
  const topTracks = [...successGroups].sort((a, b) => b.count - a.count || b.lastAt - a.lastAt).slice(0, 8);
  const types = { video: 0, photo: 0, live: 0 };
  for (const item of occurrences) {
    const kind = item.postKind === 'photo' || item.postKind === 'live' ? item.postKind : 'video';
    types[kind] += 1;
  }
  const days = new Map();
  const now = Date.now();
  for (let i = 6; i >= 0; i -= 1) {
    const date = new Date(now - i * 86_400_000);
    days.set(date.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' }), 0);
  }
  for (const item of occurrences) {
    const key = new Date(item.at || 0).toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
    if (days.has(key)) days.set(key, days.get(key) + 1);
  }

  els.statsCards.replaceChildren();
  const cards = [
    ['Всего попыток', state.total],
    ['Успешно', occurrences.length],
  ];
  if (!state.hideFailed) cards.push(['Неудачных', failedAttempts]);
  cards.push(
    ['Уникальных треков', successGroups.length],
    ['Исполнителей', artists.size],
    ['В избранном', successGroups.filter((group) => group.favorite).length],
  );
  for (const [label, value] of cards) {
    const card = el('div', 'stat-card');
    card.append(el('span', 'stat-card-value', String(value)), el('span', 'stat-card-label', label));
    els.statsCards.append(card);
  }

  const fill = (node, items, emptyText) => {
    if (!node) return;
    node.replaceChildren();
    if (!items.length) {
      node.append(el('p', 'stats-empty', emptyText));
      return;
    }
    for (const [label, value] of items) node.append(statRow(label, value));
  };
  fill(els.statsArtists, topArtists.map(([name, count]) => [`@${name}`, count]), 'Пока нет авторов');
  fill(els.statsTracks, topTracks.map((group) => [group.line, group.count]), 'Пока нет треков');
  fill(els.statsTypes, [['Видео', types.video], ['Фото', types.photo], ['Эфиры', types.live]], 'Пока нет записей');
  fill(els.statsDays, [...days.entries()], 'Пока нет записей');
}

function handleHistory(data) {
  state.groups = Array.isArray(data.groups) ? data.groups : [];
  state.allowDelete = data.allowDelete === true;
  state.settings = data.settings && typeof data.settings === 'object' ? data.settings : null;
  state.hideFailed = Boolean(state.settings && state.settings.history_hide_failed === true);
  state.total = Number(data.total) || state.groups.reduce((sum, group) => sum + Number(group.count || 0), 0);
  if (state.hideFailed && filter === 'failed') {
    filter = 'all';
    for (const item of els.filters) item.classList.toggle('is-active', item.dataset.filter === 'all');
  }
  for (const key of [...expanded]) {
    if (!state.groups.some((group) => group.key === key)) expanded.delete(key);
  }
  for (const key of [...state.selected]) {
    if (!state.groups.some((group) => group.key === key)) state.selected.delete(key);
  }
  if (!state.allowDelete || !state.total) {
    state.selectMode = false;
    state.selected.clear();
  }
  render();
  renderSettings();
  if (activeTab === 'stats') renderStats();
}

function renderSettings() {
  const settings = state.settings;
  if (!settings) return;
  els.setRecord.value = String(settings.record_seconds || 'auto');
  els.setLanguage.value = String(settings.language || '');
  els.setAutoCopy.checked = settings.auto_copy !== false;
  els.setPreferMetadata.checked = settings.prefer_metadata !== false;
  els.setAllowDelete.checked = settings.history_allow_delete === true;
  els.setHideFailed.checked = settings.history_hide_failed === true;
  els.setHotkey.textContent = String(settings.hotkey || 'не назначен');
}

function setTab(tab) {
  activeTab = tab === 'settings' || tab === 'stats' ? tab : 'history';
  for (const button of els.tabs) {
    button.classList.toggle('is-active', button.dataset.tab === activeTab);
  }
  els.historyView.hidden = activeTab !== 'history';
  els.statsView.hidden = activeTab !== 'stats';
  els.settingsView.hidden = activeTab !== 'settings';
  if (activeTab === 'settings') renderSettings();
  if (activeTab === 'stats') renderStats();
}

function selectedOccurrenceIds() {
  return state.groups
    .filter((group) => state.selected.has(group.key))
    .flatMap((group) => group.occurrences.map((item) => item.id));
}

globalThis.octoPanel.onMessage((data) => {
  if (!data || typeof data !== 'object') return;
  if (data.type === 'history') {
    handleHistory(data);
    return;
  }
  if (data.type === 'art' && data.url && data.data) {
    artCache.set(String(data.url), String(data.data));
    for (const node of artNodes.values()) {
      if (node.url === data.url) setArt(node, data.data);
    }
  }
});

els.list.addEventListener('click', (event) => {
  const action = event.target.closest('[data-act]');
  if (action) {
    event.preventDefault();
    event.stopPropagation();
    const act = action.dataset.act;
    if (act === 'open-shazam') send({ type: 'open-shazam', url: action.dataset.url });
    else if (act === 'search-tiktok') send({ type: 'search-tiktok', line: action.dataset.line });
    else if (act === 'open-post') send({ type: 'open-post', url: action.dataset.url });
    else if (act === 'copy') send({ type: 'copy', text: action.dataset.text });
    else if (act === 'favorite') {
      send({
        type: 'favorite',
        key: action.dataset.key,
        favorite: action.dataset.favorite === '1',
      });
    } else if (act === 'edit-tags') {
      const tags = String(action.dataset.tags || '')
        .split(',')
        .map((tag) => tag.trim())
        .filter(Boolean);
      send({ type: 'edit-tags', key: action.dataset.key, tags });
    } else if (act === 'edit-note') {
      send({ type: 'edit-note', key: action.dataset.key, note: action.dataset.note || '' });
    } else if (act === 'delete') {
      const ids = String(action.dataset.ids || '')
        .split(',')
        .map((value) => value.trim())
        .filter(Boolean);
      if (ids.length) send({ type: 'delete', ids });
    }
    return;
  }

  const head = event.target.closest('[data-toggle]');
  if (!head) return;
  const key = String(head.dataset.toggle || '');
  if (!key) return;
  if (expanded.has(key)) expanded.delete(key);
  else expanded.add(key);
  render();
});

function applyQuery() {
  query = String(els.query.value || '');
  render();
}

els.query.addEventListener('input', applyQuery);
els.query.addEventListener('search', applyQuery);
els.query.addEventListener('change', applyQuery);
els.query.addEventListener('keyup', (event) => {
  if (event.key === 'Enter' || event.key === 'Escape') applyQuery();
});

for (const chip of els.filters) {
  chip.addEventListener('click', () => {
    filter = String(chip.dataset.filter || 'all');
    for (const item of els.filters) item.classList.toggle('is-active', item === chip);
    render();
  });
}

els.sort.addEventListener('change', () => {
  state.sort = String(els.sort.value || 'recent');
  render();
});

els.favoritesFilter.addEventListener('click', () => {
  state.favoritesOnly = !state.favoritesOnly;
  els.favoritesFilter.classList.toggle('is-active', state.favoritesOnly);
  els.favoritesFilter.setAttribute('aria-pressed', state.favoritesOnly ? 'true' : 'false');
  render();
});

for (const tab of els.tabs) {
  tab.addEventListener('click', () => setTab(String(tab.dataset.tab || 'history')));
}

els.refresh.addEventListener('click', () => send({ type: 'refresh' }));

els.selectMode.addEventListener('click', () => {
  state.selectMode = !state.selectMode;
  if (!state.selectMode) state.selected.clear();
  render();
});

els.cancelSelect.addEventListener('click', () => {
  state.selectMode = false;
  state.selected.clear();
  render();
});

els.selectAll.addEventListener('click', () => {
  const visibleKeys = visibleGroups().map((group) => group.key);
  const allSelected =
    visibleKeys.length > 0 && visibleKeys.every((key) => state.selected.has(key));
  if (allSelected) {
    for (const key of visibleKeys) state.selected.delete(key);
  } else {
    for (const key of visibleKeys) state.selected.add(key);
  }
  render();
});

els.deleteSelected.addEventListener('click', () => {
  const ids = selectedOccurrenceIds();
  if (ids.length) send({ type: 'delete', ids });
});

els.clearAll.addEventListener('click', () => {
  const ids = state.groups.flatMap((group) => group.occurrences.map((item) => item.id));
  if (ids.length) send({ type: 'delete', ids });
});

els.settingsForm.addEventListener('submit', (event) => {
  event.preventDefault();
  els.settingsStatus.textContent = 'Сохраняю…';
  send({
    type: 'save-settings',
    values: {
      record_seconds: els.setRecord.value,
      language: els.setLanguage.value,
      auto_copy: els.setAutoCopy.checked,
      prefer_metadata: els.setPreferMetadata.checked,
      history_allow_delete: els.setAllowDelete.checked,
      history_hide_failed: els.setHideFailed.checked,
    },
  });
});

els.changeHotkey.addEventListener('click', () => {
  els.settingsStatus.textContent = 'Нажмите сочетание в окне TikTok…';
  send({ type: 'setting-action', key: 'hotkey_action' });
});

els.exportCsv.addEventListener('click', () => {
  els.settingsStatus.textContent = 'Открываю диалог сохранения CSV…';
  send({ type: 'setting-action', key: 'export_action' });
});

send({ type: 'ready' });

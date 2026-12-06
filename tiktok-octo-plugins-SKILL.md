---
name: tiktok-octo-plugins
description: Создание, отладка и упаковка плагинов для десктоп-клиента TikTok Octo на базе изолированного API window.octo.
---

# Плагины TikTok Octo — инструкция для ИИ-ассистента

Плагин — это ZIP с расширением `.octoplugin`: манифест `plugin.json` и JavaScript. Код выполняется в отдельном скрытом окне Electron (`sandbox: true`, `contextIsolation: true`), без Node.js, файловой системы и прямого сетевого доступа. Всё взаимодействие с клиентом идёт только через глобальный объект `window.octo` и разрешения, объявленные в манифесте.

На странице TikTok плагин работает в изолированном мире: DOM доступен, внутренние переменные сайта — нет. Прямой сети, `eval`, cookie и хранилищ сайта в этом мире нет.

## 1. Структура плагина

```text
my-plugin/
├── plugin.json      # манифест, обязателен
├── index.js         # точка входа, обязательна
├── style.css        # любые CSS (по желанию)
├── icon.png         # иконка для менеджера (по желанию)
├── screens/         # до 4 скриншотов для карточки (по желанию)
├── README.md        # описание для людей
└── LICENSE          # лицензия, нужна для публикации
```

Пакет — до 8 МБ, распакованный — до 24 МБ, до 200 файлов, отдельный файл — до 6 МБ, точка входа — до 2 МБ. Разрешены `.js`, `.json`, `.css`, `.md`, `.txt`, `.png`, `.jpg`, `.jpeg`, `.webp`, `.svg`, `.woff`, `.woff2`, `.ttf`, `.otf`, `.ico`, а также `LICENSE`, `COPYING` и `NOTICE`. Запрещены `.html`, `.wasm`, `.node`, `.so`, `.dll`, `.exe`, `.sh`, `.py`, `.jar` и другие исполняемые форматы.

## 2. Манифест `plugin.json`

```json
{
  "id": "app.example.my-plugin",
  "name": "Мой плагин",
  "version": "1.0.0",
  "apiVersion": 1,
  "minAppVersion": "0.5.0",
  "description": "Коротко, что делает плагин.",
  "author": {
    "name": "Ваше имя",
    "url": "https://github.com/author"
  },
  "license": "MIT",
  "homepage": "https://github.com/author/my-plugin",
  "source": "https://github.com/author/my-plugin",
  "main": "index.js",
  "icon": "icon.png",
  "screenshots": ["screens/feed.png"],
  "permissions": ["page:css"],
  "settings": [
    {
      "key": "enabled",
      "type": "boolean",
      "title": "Включено",
      "description": "Пояснение для пользователя.",
      "default": true
    }
  ],
  "changelog": "Что изменилось в этой версии."
}
```

Обязательные поля: `id`, `name`, `version`, `apiVersion` (сейчас только `1`), `description`, `author`. `license` и `source` нужны для публикации.

- `id` — латиница, цифры, точки и дефисы, начинается с буквы, до 64 символов, например `app.author.my-plugin`.
- `version` — SemVer: `1.2.3` или `1.2.3-beta.1`.
- `minAppVersion` — минимальная версия клиента, на которой плагин проверен.
- `permissions` — только известные разрешения (см. раздел 5). Неизвестное разрешение — ошибка установки.
- `networkHosts` — обязательны при разрешении `network`, до 30 хостов, можно `*.example.com`.
- `cosmetic: true` — пак только с CSS, разрешено единственное `page:css`.
- `module: true` — запускать `index.js` как ES-модуль (только относительные импорты `./`).

Настройки: `boolean`, `string`, `textarea`, `number`, `select`, `color`, `secret`, `action`. `key` — `lower_snake_case` до 48 символов. `secret` шифруется и читается через `octo.secrets`; `action` рисует кнопку и вызывает `octo.onSettingAction`.

## 3. Жизненный цикл

```js
octo.onActivate(async () => {
  await octo.commands.add({
    id: 'hello',
    title: 'Поздороваться',
    run: () => octo.notify('Привет'),
  });
});

octo.onDeactivate(async () => {
  await octo.commands.remove('hello').catch(() => {});
});
```

| Метод                       | Когда вызывается                                      |
| :-------------------------- | :---------------------------------------------------- |
| `octo.onActivate(fn)`       | плагин запущен, можно регистрировать команды          |
| `octo.onDeactivate(fn)`     | плагин выключают; до 800 мс на уборку                 |
| `octo.onPageReady(fn)`      | страница TikTok загрузилась; `fn({ url, title })`     |
| `octo.onPageNavigate(fn)`   | SPA-переход внутри TikTok                             |
| `octo.onSettingsChange(fn)` | пользователь изменил настройку; `fn(values)`          |
| `octo.onSettingAction(fn)`  | нажата кнопка настройки с типом `action`              |
| `octo.onThemeChange(fn)`    | изменилась тема или палитра приложения                |

Не регистрируйте команды и строки панели на верхнем уровне файла — только в `onActivate`. В `onDeactivate` убирайте свои DOM-узлы, таймеры и слушатели: CSS, команды, строки панели и диалоги приложение снимает само.

## 4. API `window.octo`

Базовые возможности доступны всем плагинам: команды, панель, диалоги, хранилище, настройки, уведомления, тема, логи.

```js
// Команды и панель
await octo.commands.add({ id, title, description, run });
await octo.commands.remove(id);
await octo.ui.panelRow({ id, label, description, run });
await octo.ui.updatePanelRow(id, { label, description, badge });
await octo.ui.removePanelRow(id);

// Диалоги и меню
await octo.ui.confirm({ title, message });
await octo.ui.prompt({ title, placeholder });
await octo.ui.pick({ title, items: [{ value, label, description }] });
await octo.ui.contextMenu.add({ id, title, run(context) });
await octo.ui.contextMenu.remove(id);

// Сообщения
octo.notify('Текст');                      // до 300 символов
await octo.ui.overlay.show({ text, timeoutMs }); // разрешение overlay
await octo.ui.overlay.hide(id);
await octo.os.notify({ title, body });     // разрешение os:notify

// Данные
const values = octo.settings.get();        // объект всех настроек
await octo.storage.set(key, value);        // до 256 КБ JSON
await octo.storage.get(key);
await octo.storage.keys();
await octo.storage.usage();
await octo.storage.remove(key);
await octo.storage.clear();
await octo.secrets.set(key, value);        // шифрованные секреты
await octo.secrets.get(key);

// Тема и язык
const theme = await octo.theme.get();      // { mode, dark, amoled, palette, tokens }
const { locale, dir } = await octo.i18n.get();

// Страница TikTok
await octo.page.injectCSS(css);            // разрешение page:css
await octo.page.setCSS(key, css);
await octo.page.removeCSS(key);
const result = await octo.page.run('return document.title;'); // page:script
const media = await octo.page.getMediaInfo();
const stop = await octo.page.watch('comments', '[data-e2e="comment-item"]', fn);
await stop();

// Плеер и лента
await octo.playback.playPause();
await octo.playback.seek(seconds);
await octo.playback.setVolume(0.4);
await octo.playback.setSpeed(1.5);
const off = octo.playback.onChange(fn);
await octo.feed.next();
await octo.feed.prev();

// Сеть и навигация
const response = await octo.net.fetch(url, { method: 'GET', headers }); // network
await octo.navigate('/@username');         // navigation
await octo.openExternal('https://...');    // links
await octo.downloads.add(url);             // downloads
await octo.clipboard.write(text);          // clipboard
await octo.shortcuts.add({ id, title, accelerator, run }); // shortcuts
octo.log('текст');                         // без токенов и персональных данных
```

`octo.page.run` выполняется как тело функции: используйте `return`. Результат должен сериализоваться в JSON. HTML вставлять нельзя — только DOM-методы (`createElement`, `append`, `textContent`).

## 5. Разрешения

| Разрешение    | Что даёт                                                   |
| :------------ | :--------------------------------------------------------- |
| `page:css`    | добавлять, обновлять и удалять CSS на странице             |
| `page:script` | DOM, `getMediaInfo`, `watch` и скрипт в изолированном мире |
| `network`     | запросы только на хосты из `networkHosts`                  |
| `navigation`  | открывать страницы tiktok.com в приложении                 |
| `shortcuts`   | назначать горячие клавиши                                  |
| `links`       | открывать https-ссылки в браузере                          |
| `playback`    | управлять плеером и подписываться на его состояние         |
| `feed`        | перелистывать ленту вперёд и назад                         |
| `downloads`   | запускать загрузку по ссылке TikTok или его CDN            |
| `overlay`     | показывать короткую текстовую плашку поверх страницы       |
| `i18n`        | узнавать язык интерфейса и направление текста              |
| `clipboard`   | копировать текст в буфер обмена                            |
| `os:notify`   | показывать системные уведомления от имени приложения       |

Просите минимум: если хватает CSS — не берите `page:script`. Установка отклоняет манифест, где прав меньше, чем использует код.

## 6. Правила и запреты

- Нельзя `require`, `process`, `Buffer`, `ipcRenderer`, `eval`, `new Function`, динамический `import()`.
- Нельзя прямой `fetch`, `XMLHttpRequest`, `WebSocket`, `EventSource`, `sendBeacon` — только `octo.net.fetch` с разрешением `network`.
- Нельзя `document.cookie`, `localStorage`, `sessionStorage`, `indexedDB`, `caches` — данные только в `octo.storage` и `octo.secrets`.
- Нельзя `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, `<iframe>`, `<script>`, `window.open`.
- Нельзя Worker, WebAssembly, майнинг, обфускацию, длинные base64-блоки и `\x`/`\u`-последовательности для сокрытия кода.
- Нельзя читать буфер обмена, собирать или отправлять данные пользователя, cookies, токены и содержимое переписки.
- Нельзя парсить приватные API TikTok, накручивать просмотры и лайки, обходить защиты сайта.
- Внешние адреса в CSS запрещены: картинки и шрифты — только `data:` или относительные пути.
- Токены и персональные данные не пишите в `octo.log`.

## 7. Лимиты

- `octo.storage` — 256 КБ JSON на плагин; `octo.secrets` — 64 КБ на значение, 128 КБ на плагин.
- Команды — до 64, строки панели — до 64.
- CSS — до 512 КБ на плагин.
- `octo.page.run` — таймаут 10 секунд, результат до 256 КБ, до 120 вызовов в минуту.
- `octo.net.fetch` — только https (и localhost для разработки), таймаут 15 секунд, ответ до 2 МБ, 30 запросов в минуту.
- `octo.notify` — 300 символов, не чаще 20 раз в минуту.
- Зависший плагин останавливается через 5 секунд, после трёх падений подряд отключается.

## 8. Разработка, тест и упаковка

```bash
npm run plugin:new -- my-plugin        # заготовка плагина
npm run plugin:dev -- my-plugin        # проверка манифеста при изменениях
OCTO_PLUGIN_DEV_DIR="$PWD/my-plugin" npm start   # hot reload, запускает человек
node scripts/pack-plugin.js my-plugin --out plugins/packages
```

Установка: **Плагины → Менеджер плагинов** (Ctrl+Shift+E) → **Установить из файла…** → `.octoplugin`.

Тест без Electron — мок `plugins/sdk/octo-mock.js`:

```js
const { createOctoMock } = require('./octo-mock.js');
const { octo, state, emit } = createOctoMock({ settings: { greeting: 'Привет' } });
globalThis.octo = octo;
require('./index.js');
await emit('activate');
// проверяйте state.commands, state.notifications и т. п.
```

Перед сдачей: `npm run lint` и `npx prettier --check` по своим файлам. Агент не запускает GUI и `npm start` без разрешения пользователя: установку и работу на живой ленте проверяет человек.

## 9. Публикация

- Публичный репозиторий в `source` содержит ровно тот код, что в пакете.
- В манифесте — SPDX-лицензия, в пакете — файл `LICENSE`.
- SemVer и `changelog` для каждой версии. Опубликованную версию нельзя перезаписывать.
- Минимальные `permissions` и `networkHosts`, соответствующие коду.
- Не меняйте `author.name` и ключ подписи между версиями — иначе пользователи потеряют настройки и данные.
- Никакой скрытой рекламы, реферальных ссылок и платных сервисов за кнопкой установки.

Документация: https://github.com/octomood/tiktok-octo/blob/main/docs/plugins/README.md
Правила публикации: https://github.com/octomood/tiktok-octo/blob/main/docs/plugins/PUBLISHING.md
Канал плагинов: https://t.me/octo_plugins

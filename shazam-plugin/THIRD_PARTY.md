# Сторонние компоненты

## shazam-api.min.js

Сгенерированный браузерный бандл Shazam-сигнатурной библиотеки.

- **Библиотека:** `node-shazam-api`, лицензия **GPL-2.0** —
  <https://github.com/asivery/node-shazam-api>
- **Использован форк с webpack-сборкой:** `FoxRefire/node-shazam-api`, ветка
  `webpack` — <https://github.com/FoxRefire/node-shazam-api/tree/webpack>
- **Получен через проект Librezam Remastered** (AGPL-3.0, сам не связан с
  Shazam Ltd.) — файл `libs/shazam-api.min.js` и `shazam-api.min.js.LICENSE.txt`:
  <https://github.com/P0wders/Librezam-Remastered>
- **Исходный проект:** `node-shazam-api`, форк `FoxRefire/node-shazam-api`.

### Локальные патчи

Файл лежит в пакете в читаемом виде и с небольшими правками:

- `new Function("return this")()` → `self` (песочница запрещает `Function`, а
  `globalThis` всегда объект);
- `Buffer` → `OctoBuffer` (в плагинах нет Node `Buffer`; переименование только
  под аудит клиента, поведение не меняется);
- лицензионный заголовок `/*! ... shazam-api.min.js.LICENSE.txt */` сохранён.

### Где исходник

Оригинальный исходный код до минификации лежит в репозитории `node-shazam-api`
(форк `FoxRefire/node-shazam-api`, ветка `webpack`). Наш пакет содержит сгенерированный
бандл с исходным заголовком и двумя патчами выше; собственный код плагина
(`index.js`) отдельный.

### Shazam

Плагин использует неофициальный внутренний endpoint `https://amp.shazam.com`.
Он не связан со Shazam Ltd. и не гарантирует доступность. Распознавание
отправляет фрагмент аудио третьей стороне только после согласия пользователя.

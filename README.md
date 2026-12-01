## Сборка `.octoplugin`

Плагин собирается **только** встроенным скриптом TikTok Octo
`scripts/pack-plugin.js`; у самого `test-plugin` нет `npm build`, `npm install`
и собственной `package.json`. Нужен Node ≥ 20 и клон TikTok Octo с установленными
зависимостями.

### Быстро (как сейчас, из `octo-plugins`)

```bash
# 1. клонировать скрипты сборщика
git clone https://github.com/octomood/tiktok-octo.git /tmp/tiktok-octo
cd /tmp/tiktok-octo && npm ci

# 2. собрать плагин из папки test-plugin в octo-plugins
node /tmp/tiktok-octo/scripts/pack-plugin.js /home/miku/octo-plugins/test-plugin \
  --out /home/miku/octo-plugins/test-plugin
```

Результат: `test-plugin/app.pashahatsune.test-plugin-0.1.0.octoplugin`.
Версия берётся из `plugin.json`; перед пересборкой поднимите `version` (SemVer,
нельзя перезаписать опубликованную версию другим содержимым).

### Внутри клона TikTok Octo

Если положить папку `test-plugin` в `plugins/`:

```bash
cd /path/to/tiktok-octo
npm ci
node scripts/pack-plugin.js plugins/test-plugin --out plugins/packages
```

### Что делает скрипт

- проверяет манифест, права, `networkHosts`, размеры и список файлов;
- запускает статический аудит (блокирует `eval`/`Function`, `require`, `process`,
  прямые `fetch`/XHR/WebSocket, `innerHTML`, cookie/storage, `Buffer`, воркеры,
  обфускацию, `new Function`, динамический `import()` и т.п.);
- требует, чтобы используемые `octo.*`-API совпадали с заявленными разрешениями;
- делает детерминированный ZIP (фиксированная дата и порядок файлов);
- печатает SHA-256 пакета и, если задан `--key`, подпись Ed25519;
- предупреждения не всегда блокируют сборку; блокирующие находки — да.

### Подпись (для канала, не обязательно для личного использования)

```bash
node /tmp/tiktok-octo/scripts/plugin-keygen.js --trust
node /tmp/tiktok-octo/scripts/pack-plugin.js test-plugin \
  --out test-plugin \
  --key "$OCTO_PLUGIN_SIGNING_KEY" \
  --require-signature
```

`OCTO_PLUGIN_SIGNING_KEY` — путь к PEM или сам PEM. Приватный ключ **нельзя**
класть в репозиторий, пакет, логи или CI-артефакты. Без подписи плагин можно
ставить как «без подписи», но с правами `page:script`/`network` будет предупреждение.
Официальная сборка плагинов TikTok Octo использует `npm run plugin:sign` или
workflow «Подпись плагинов» в клоне TikTok Octo.

### Подключить локально без сборки (для теста)

```bash
OCTO_PLUGIN_DEV_DIR=/home/miku/octo-plugins npm start
```

в клоне TikTok Octo загружает папку `test-plugin` как dev-плагин с hot reload.
Для обычного использования установите собранный `.octoplugin` через
**Плагины → Установить из файла…**.

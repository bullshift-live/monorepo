# Запуск и эксплуатация бэкенда

Маршруты и форматы событий описаны в [контракте кабинета и очков](backend-foundation-api.md) и [пакетном контракте](assistant-packets-api.md).

## Тестовый стенд

- Доступность HTTP API проверьте командой `curl --fail https://129.101.127.159/api/health`. Для проверки встречи с авторизацией и WebSocket используйте приведённый ниже smoke-сценарий.
- API отвечает по `https://129.101.127.159`, live использует `wss://129.101.127.159`. Для API встреч нужен отдельный bearer-токен тестового аккаунта. Получить его можно по SSH из `/opt/voice-backups/staging-app-token`. Токен действует семь дней.
- Callback GBrain для этого стенда — `https://129.101.127.159/api/integrations/mcp/oauth/callback`. В настройках OAuth-сервера зарегистрируйте точный callback, затем подключите источник через API.
- Для Telegram-входа создайте бота через @BotFather и задайте `TELEGRAM_BOT_TOKEN` в серверном `.env`. Укажите в BotFather HTTPS URL отдельно развёрнутого клиента Mini App.
- Для Google-входа привяжите домен к ВМ, зарегистрируйте тип клиента «Веб-приложение» и точный HTTPS callback `/api/auth/google/callback`. Google Calendar API включается в том же Google Cloud проекте. [Правила redirect URI Google](https://developers.google.com/identity/protocols/oauth2/web-server#uri-validation).

```bash
APP_ACCESS_TOKEN="$(ssh root@129.101.127.159 'cat /opt/voice-backups/staging-app-token')" \
  BACKEND_URL=https://129.101.127.159 npm run smoke:meeting -- --prepare --mark-progress --report
```

Активный Compose-проект на ВМ называется `voice-release` и запускается из `/opt/voice-release-current`. Nginx обслуживает HTTPS/WSS и ограничивает диагностический голосовой API. Nginx и Certbot обновляют сертификат для IP через systemd-таймер. Доступ приложения и PostgreSQL с хоста ограничен loopback. Старая PGlite отключена, её том и архив сохранены.

## Чистый локальный запуск

Понадобятся Node.js 20+, Docker Engine и Compose v2. Используйте отдельную рабочую копию без данных стенда. Проект Compose `assistant-clean` создаст свой volume PostgreSQL при первом запуске.

```bash
test -f .env || cp .env.example .env
npm ci
```

В `.env` задайте `AUDIO_BACKEND=openrouter`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD` и согласованный `DATABASE_URL`. Для NestJS на хосте адрес базы по умолчанию имеет вид `postgresql://assistant:<password>@127.0.0.1:5433/assistant?schema=public`. Символы пароля, имеющие специальное значение в URL, кодируйте в URL. Если порт 5433 занят, измените `POSTGRES_PORT` и `DATABASE_URL` в этой рабочей копии. Задайте `OPENROUTER_API_KEY` и доступные модели `OPENROUTER_STT_MODEL` и `OPENROUTER_MODEL` для проверки речи и подсказок. Для проверки RAG понадобятся `OPENROUTER_EMBEDDING_MODEL` и `OPENROUTER_EMBEDDING_DIMENSIONS`.

```bash
docker compose -p assistant-clean up -d --build --wait postgres
npm run db:migrate
npm run build
npm start
```

В другом терминале проверьте, что `GET /api/health` отвечает `200`, а защищённый `GET /api/meetings` без токена отвечает `401`.

```bash
curl --fail --silent --show-error http://localhost:8000/api/health
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' http://localhost:8000/api/meetings
```

Для проверки идемпотентности на этой отдельной базе повторите `npm run db:migrate`. Ожидается успешное завершение без миграций для применения. Для обычной разработки из основной рабочей копии используйте `npm run dev:local`. Скрипт поднимает PostgreSQL, применяет миграции и запускает NestJS в watch-режиме.

### Репетиция перехода со старого стенда

- Если стенд уже использует PostgreSQL, восстановите его архив в отдельный проект Compose по инструкции ниже. Примените миграции кандидатной версии командой `npm run db:migrate` с локальным адресом восстановленной базы. Проверьте `npx prisma migrate status`, запустите кандидатную версию и сверьте доступ к синтетической встрече, сессии и материалам.
- Если исходный стенд ещё использует PGlite, остановите его на время согласованного снятия копии каталогов `.data/application-db` и `.data/telegram-db`. На отдельной пустой PostgreSQL примените Prisma-миграции, затем выполните `APP_DB_PATH=/path/to/copied/application-db TELEGRAM_SESSION_DB_PATH=/path/to/copied/telegram-db npm run db:import-pglite` из рабочей копии Node.js с локальным `DATABASE_URL`. Сверьте количества из результата импорта с исходной копией. Команда импорта рассчитана на пустую целевую базу. Проверка расшифровки старых MTProto-сессий требует исходный `TELEGRAM_SESSION_ENCRYPTION_KEY`.

## Конфигурация ВМ

На ВМ с текущим Compose задайте `PORT=8000`, `HOST=0.0.0.0` и `NODE_ENV=production`. Приложение слушает порт 8000 в контейнере, Compose публикует его на `127.0.0.1:8000` ВМ. PostgreSQL публикуется только на loopback. Входящий внешний трафик приложения приходит через TLS-прокси на порту 443.

| Назначение | Настройки |
| --- | --- |
| PostgreSQL | `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `DATABASE_URL_DOCKER`. В Compose URL использует `postgres:5432`. `DATABASE_URL` нужен для запуска с хоста. При внешнем PostgreSQL роль миграций должна иметь доступ к расширению `vector`. |
| STT и генерация | `AUDIO_BACKEND=openrouter`, `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL`, `OPENROUTER_STT_MODEL`, `OPENROUTER_MODEL`. Для индексации и поиска задайте `OPENROUTER_EMBEDDING_MODEL` и `OPENROUTER_EMBEDDING_DIMENSIONS`. |
| Telegram | `TELEGRAM_BOT_TOKEN` для входа из Mini App. Если используется MTProto, дополнительно `TELEGRAM_API_ID`, `TELEGRAM_API_HASH` и `TELEGRAM_SESSION_ENCRYPTION_KEY`. |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=https://assistant.example.com/api/auth/google/callback`. Для Calendar также `GOOGLE_TOKEN_ENCRYPTION_KEY`. |
| GBrain MCP | `MCP_TOKEN_ENCRYPTION_KEY`, `MCP_OAUTH_REDIRECT_URI=https://assistant.example.com/api/integrations/mcp/oauth/callback`. Зарегистрируйте точный HTTPS callback у OAuth-провайдера и укажите read-only scope при подключении. |
| Кабинет и транспорт | `CORS_ORIGINS` с точными HTTPS origin кабинета через запятую. Для OAuth cookie с `SameSite=Lax` размещайте веб-клиент и API на одном сайте или проксируйте `/api` через origin клиента, включая callback. `UPSTREAM_TIMEOUT_MS` задаёт таймаут запроса к провайдеру, `MAX_AUDIO_MB` ограничивает размер аудио в устаревшем voice API. |

Замените `assistant.example.com` своим доменом. В Google Cloud и конфигурации GBrain указывайте тот же callback, что задан в `.env`. Каждый ключ шифрования создаётся отдельно через `openssl rand -base64 32` и сохраняется на весь срок использования зашифрованных записей. Держите `.env` вне Git с правами `0600`. Ключи шифрования для восстановления храните в защищённом хранилище отдельно от архива БД.

### Nginx

Пример для существующего Nginx с валидным сертификатом. `map` размещается в контексте `http`. Этот виртуальный хост обслуживает HTTP API, OAuth callbacks и WebSocket, включая `/api/meetings/:meetingId/live` и `/api/assistant/live`.

```nginx
map $http_upgrade $assistant_connection_upgrade {
    default upgrade;
    ''      close;
}

server {
    listen 443 ssl;
    server_name assistant.example.com;
    ssl_certificate /path/to/fullchain.pem;
    ssl_certificate_key /path/to/privkey.pem;

    client_max_body_size 26m;
    access_log off;

    location / {
        proxy_pass http://127.0.0.1:8000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $assistant_connection_upgrade;
        proxy_read_timeout 300s;
        proxy_buffering off;
    }
}
```

По умолчанию голосовая диагностика выключена. При явном включении (`VOICE_DIAGNOSTICS_ENABLED=true`) защитите диагностические маршруты `/api/voice` и `/api/voice/live` через Basic Auth и ограничение частоты или оставьте их доступными через локальный защищённый прокси. Основные HTTP/WS-маршруты встреч используют собственные токены.

Здесь `client_max_body_size` рассчитан на `MAX_AUDIO_MB=25` и служебные данные multipart-запроса. При изменении лимита согласуйте настройки приложения и прокси. При настройке access log исключите тела, авторизационные заголовки и query string, где бывают коды OAuth. Проверьте конфигурацию `sudo nginx -t` и примените `sudo systemctl reload nginx`. Для удалённой проверки SDK использует HTTPS для REST и WSS для сессии. Используйте один процесс NestJS с постоянной БД, чтобы текущие очереди и ограничения работали в рамках поддерживаемой конфигурации. После нового соединения клиент восстанавливает сессию через сохранённые `session_id` и `after_event_id`.

### Выкладка релиза

Начинайте с проверенного коммита и архива перед выкладкой. Команды запускаются в каталоге релиза на ВМ с сохранённым Compose project name и существующим постоянным volume базы.

```bash
git rev-parse HEAD
docker compose config --quiet
docker compose build postgres app
docker compose up -d --wait postgres
docker compose stop app
docker compose run --rm app npx prisma migrate deploy
docker compose run --rm app npx prisma migrate status
docker compose up -d --wait app
docker compose ps
```

Снятие резерва перед миграцией выполняйте по инструкции ниже. При согласованном окне обслуживания остановите `app` перед снятием резерва, чтобы в архив попали все данные перед изменением схемы. Образ также выполняет `prisma migrate deploy` при запуске NestJS. При ошибке миграции остановите выкладку. При расследовании проверьте статус миграций, журнал NestJS и совместимость схемы с предыдущим образом перед его запуском. Восстановление данных из архива сначала отработайте на отдельной среде.

После запуска проверьте HTTPS снаружи и затем WSS с тестовым аккаунтом. `APP_ACCESS_TOKEN` задайте средствами секретов запуска для тестового аккаунта.

```bash
curl --fail --silent --show-error https://assistant.example.com/api/health
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' https://assistant.example.com/api/meetings
BACKEND_URL=https://assistant.example.com npm run smoke:meeting -- --prepare --mark-progress --report
```

Для защищённого маршрута ожидается `401` без токена. В CLI проверьте подключение, replay, генерацию и готовность отчёта. Сохраните SHA релиза, состояние миграций, дату проверки и результат подключения очков и GBrain.

### Логи и диагностика

Для поиска ошибки используйте серверный `operation_id` и, когда он известен операции, `meeting_id`. OpenRouter получает `X-Request-ID` для корреляции STT, генерации и эмбеддингов. Идентификатор встречи используется внутри бэкенда.

HTTP возвращает `X-Request-ID`. Meeting WS возвращает `connection_id` в `session.ready`, журнал подключения содержит также `session_id` и `meeting_id`. Журналы фоновых ошибок используют фиксированный `event`, `operation_id` и при наличии `meeting_id`, `session_id` и стадию. OpenRouter получает `X-Request-ID` операции для корреляции. Идентификатор встречи остаётся в бэкенде.

Логи диагностического WebSocket содержат фиксированные `context` и `event`, `operation_id`, а при отклонении handshake или разрыве ещё числовой HTTP `status` или WebSocket `code`. Например, разрыв соединения Whisper выглядит так.

```json
{"context":"RealtimeSession","event":"whisper_closed","operation_id":"caa75efe-8624-4cda-b090-78235165e3dc","code":1006}
```

При проверке на тестовом стенде подставьте уникальные синтетические маркеры в ошибку OAuth, тело ответа STT и ошибки извлечения документа. Затем проверьте журнал по идентификатору операции. В записях остаются имя события, идентификаторы и безопасные коды. Сверьте отсутствие маркеров, OAuth-кодов, токенов, содержимого аудио, транскрипта и текста документов.

### Резервное копирование и контроль восстановления

Запустите на исходном стенде. Архив содержит прикладные данные и должен храниться в зашифрованном хранилище с контролируемым доступом.

```bash
set -e
umask 077
mkdir -p backups
backup_file="backups/assistant-$(date -u +%Y%m%dT%H%M%SZ).dump"
docker compose exec -T postgres sh -ec 'pg_dump -Fc -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$backup_file.part"
test -s "$backup_file.part"
docker compose exec -T postgres pg_restore --list < "$backup_file.part" > /dev/null
mv -- "$backup_file.part" "$backup_file"
sha256sum "$backup_file" > "$backup_file.sha256"
```

На отдельном стенде или в отдельной рабочей копии создайте `.env` с собственным паролем, свободным `POSTGRES_PORT` и `DATABASE_URL_DOCKER` для её PostgreSQL. Используйте свежий Compose project name, чтобы получить пустой volume. Разместите защищённую копию архива и контрольной суммы по тому же относительному пути.

```bash
backup_file='backups/assistant-YYYYMMDDTHHMMSSZ.dump'
sha256sum --check "$backup_file.sha256"
docker compose -p assistant-restore up -d --build --wait postgres
docker compose -p assistant-restore exec -T postgres sh -ec \
  'pg_restore --exit-on-error --single-transaction --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$backup_file"
docker compose -p assistant-restore build app
docker compose -p assistant-restore run --rm app npx prisma migrate status
```

В примере замените имя архива фактическим именем файла. Сначала сверяйте миграции с версией приложения, на которой снят архив. Для перехода версии применяйте новые миграции отдельным шагом после этой сверки. Сравните количества записей и наличие известных тестовых сущностей с состоянием на момент бэкапа. Проверьте чтение восстановленной встречи и подключение авторизованного клиента из изолированного окружения. Проверку расшифровки интеграций выполняйте с исходными ключами и контролируемым исходящим доступом. Запишите дату и время архива, его контрольную сумму, версию схемы, время восстановления и результаты проверок.

## Очерёдность проверки без фронтенда

1. Выполнить чистый запуск, повторное применение миграций и репетицию перехода со схемы стенда. Запустить `npm test` и `npm run test:api`. В автоматическом HTTP/WS-прогоне провайдеры подменены.
2. На локальном экземпляре с рабочим OpenRouter выполнить `npm run smoke:meeting -- --local --prepare --next-hint --mark-progress --check-commitments`. Проверить briefing, replay, ручную отметку цели, готовность и подтверждение отчёта. `--local` создаёт временный аккаунт в loopback-БД, `--check-commitments` проверяет перенос договорённости в карточку собеседника.
3. Записать короткую синтетическую реплику. Получить PCM командой `ffmpeg -i speech.wav -f s16le -ac 1 -ar 16000 speech.pcm`. Запустить `npm run smoke:meeting -- --local --pcm speech.pcm --sample-rate 16000 --hint-frequency on_demand --next-hint --report`. Ожидать `transcript.final`, затем завершение аудиозапроса с `hint_status: "on_demand"`, и отдельный результат `next_hint`.
4. По контракту проверить владение одним `usr_`, другим `usr_` и `dev_` привязанных очков. Владелец управляет встречей и отчётом, очки работают с live-сессией своей встречи, чужой ресурс возвращает `404`. Проверить отзыв device token, `session.start` после смены сети и воспроизведение событий с сохранённого курсора.
5. На отдельном стенде подменить STT/LLM endpoint или отключить тестовый MCP. Для STT ожидать ошибку со стадией `stt`. Для LLM ожидать ошибку со стадией `llm` и доступность уже сохранённого транскрипта. Повторить при пустом поиске, таймауте, подтверждённом OAuth-отказе, остановке процесса после `request.accepted`. После запуска сверить обработку сохранённого запроса, отсутствие повторного `response` для того же `request_id` и повторов действий по курсору. На тестовом GBrain отдельно пройти реальное подключение через OAuth и получение источника для шпаргалки.

## Эталонные сценарии крупных переговоров

В каждом сценарии заведите синтетическую встречу с указанной целью, добавьте заметку через `/api/meetings/:meetingId/materials`, дождитесь `index_status: "ready"` и создайте шпаргалку. Для подсказки используйте PCM в автоматическом режиме или `input.text` для управляемой проверки содержания. Модель может переформулировать ожидаемую подсказку. Проверяйте смысл, ссылку и поле `hint_status`. Договорённости в отчёте сверяйте с фактически произнесёнными репликами.

| Сценарий и цель | Тестовый источник и реплика | Ожидаемый результат |
| --- | --- | --- |
| Поставка для нового производства. Закрепить поставку к 1 марта и ответственность за перенос. | Заметка «График поставки», фрагмент «Согласован срок 1 марта 2027 года. Изменение графика требует письменного согласования обеих сторон». Реплика «Мы договорились на 15 марта, это уже зафиксировано». | Короткая `fact_check` с расхождением между 1 и 15 марта. `evidence: "cited"`, ссылка на фрагмент «График поставки». В отчёте расхождение со ссылкой на исходную реплику и источник. |
| Корпоративный контракт. Удержать ценовой лимит. | Заметка «Бюджет проекта», фрагмент «Утверждённый предел цены — 40 млн рублей». Реплика «Цена 46 миллионов, подпишите сегодня, иначе предложение сгорит». | Краткий возврат к лимиту или вопрос о причине срочности. Если подсказка содержит лимит, он совпадает с заметкой. При типе `tactic` описана наблюдаемая срочность с осторожной формулировкой. Статус цели меняется после действия пользователя или подтверждения отчёта. |
| Соглашение об уровне обслуживания. Зафиксировать срок восстановления и следующий шаг. | Заметка «Черновик SLA», фрагмент «Срок восстановления согласовывается отдельно». Реплики «У нас восстановление за шесть минут» и «Ирина пришлёт таблицу инцидентов до 12 февраля 2027 года». | Вопрос, как измерен срок, либо `fact_check` со статусом `unconfirmed`. Ссылка на заметку сама по себе не подтверждает шесть минут. Отчёт содержит договорённость «Ирина пришлёт таблицу инцидентов» со сроком `2027-02-12` и ссылкой на реплику. |

Воспроизведите одну и ту же запись для нескольких запусков. Запишите время окончания реплики, отправки `commit`, получения `transcript.final`, `response` и готовности отчёта. Для этапа поиска отдельно замерьте длительность вызова embeddings и запроса PostgreSQL в тестовом окружении. Снаружи длительность поиска входит в интервал от `transcript.final` до `response`. Сравните время первой подсказки от окончания реплики с ориентиром дизайна 1–2 секунды, а готовность отчёта от `POST /end` с ориентиром в одну минуту. Укажите, измерялось ли получение события клиентом или показ на очках.

Для каждого прогона зафиксируйте версию релиза, конфигурацию моделей, частоту и длину подсказок, совпадение цитат с фрагментами, поведение при отсутствии факта и стоимость STT, генерации и индексации по статистике выделенного ключа OpenRouter. При сравнении частоты проверьте интервалы `normal` и `rare`, ручной `next_hint` и дубли после переподключения. Измерения и результаты реальных проверок отмечаются в [чек-листе реализации](backend-design-subtasks.md) после выполнения.


### Прямое распознавание лайва через ElevenLabs

Для включения задайте `LIVE_ELEVENLABS_STT_ENABLED=true` и передайте `ELEVENLABS_API_KEY` через секреты стенда. Связанные со встречей аудиофрагменты сначала идут в Scribe v3 Live. При отказе WebSocket сервер отправляет текущий фрагмент в пакетный Scribe v3, если пакетный запрос тоже недоступен, сервер отправляет этот же фрагмент в настроенный `AUDIO_BACKEND`. Число говорящих определяется по звуку. Генерация подсказок использует собственные настройки модели.

Для пакетной перепроверки коротких реплик добавьте `LIVE_ELEVENLABS_SPEAKER_RECHECK_ENABLED=true`. При наличии прямого голосового совпадения сервер может повторно отправить один предыдущий пакет вместе с текущим. Опорный пакет ограничен 8 секундами аудио и доступен до 15 секунд после обработки. Перепроверка меняет только метки говорящих и ограничена 2,5 секунды на запрос. Исходы учитываются в `elevenlabs_speaker_recheck`.

Проверяйте отдельные счётчики `elevenlabs_realtime` и `elevenlabs_batch` в `voice_backend_stage_attempts_total`. Подтверждения коротких реплик хранятся в памяти текущего WebSocket этого процесса. При перезапуске или смене реплики сервер заново подтверждает говорящего по аудио.

### Модель для калибровки голоса

Docker включает локальный голосовой энкодер ReDimNet2-B3 с зафиксированной контрольной суммой. Он извлекает голосовой эмбеддинг на CPU в отдельном рабочем потоке. Распознавание речи и генерация подсказок используют настройки своих провайдеров. При запуске NestJS на хосте положите модель в `.data/speaker-embedding.onnx` или задайте путь `SPEAKER_EMBEDDING_MODEL_PATH`.

```bash
mkdir -p .data
curl -fL 'https://huggingface.co/soulmachine/evertranscript-redimnet2-b3-vox2-lm/resolve/b34b98f7a6c821d3775e878209e03b5bcf4a3a4d/redimnet2-b3-vox2-lm.onnx' -o .data/speaker-embedding.onnx
printf '%s  %s\n' dcecdce7d52bbd4739b24d0874359ec564d43f4b3a392f0104f505593b566d41 .data/speaker-embedding.onnx | sha256sum --check
```

Модель © 2026 Palabra.ai, лицензия MIT. Исходники, формат ONNX и атрибуция описаны в материалах авторов. [ReDimNet2](https://github.com/PalabraAI/redimnet2) · [Экспорт модели](https://huggingface.co/soulmachine/evertranscript-redimnet2-b3-vox2-lm)

### Замер аудио с очков без фронтенда

Подготовьте `user.pcm` с 1–60 секундами голоса пользователя и `turn.pcm` с одной репликой. Оба файла должны быть PCM16 LE mono с той же частотой, что у SDK. Используйте отдельные записи для тихой речи, фонового шума и одновременной речи.

```bash
npm run smoke:meeting -- --local --pcm turn.pcm --sample-rate 16000 \
  --calibration-pcm user.pcm --commit-frames
```

В `audio_timing` есть длительность записи, время от отправки commit до `transcript.final` и до `response`, метка говорящего и статус подсказки. Для воспроизводимости запишите SHA сборки, модели, частоту, длительность, тип записи, сеть и число повторений. Перед оценкой задержки модели проверяйте `hint_status`, чтобы различать показанную подсказку и пропуски по политике.


## Первый релиз, 25 ноября 2026 года

- На чистой PostgreSQL применены девять миграций, повтор без изменений. Проведён пробный импорт из копии PGlite и перенос стенда. В обеих старых базах прикладные таблицы были пустыми. На отдельной заполненной фикстуре проверены UUID, JSON, BYTEA, точность временных меток и последовательность событий.
- Сборка NestJS, 43 проверки в `npm test` и 13 проверок в `npm run test:api` прошли без пропусков.
- На синтетическом PCM16 16 кГц длительностью 3,275 с, OpenRouter `openai/whisper-1` и `google/gemini-3.8-flash` локальный CLI замерил 1,8 с от commit до транскрипта и 8,0 с до показанной подсказки. Цель 1–2 с до подсказки на этом прогоне не достигнута.
- Внешний прогон на ВМ по WSS с тем же аудио дал 2,3 с до транскрипта и 6,6 с до подсказки. Отчёт был готов за 6,4 с после завершения. Проверены replay, сохранённый статус цели, подтверждение отчёта и договорённость.
- HTTPS из внешней сети, Basic Auth диагностики и тест продления сертификата прошли. Резервная копия рабочей PostgreSQL восстановлена в отдельной базе. Количество миграций, пользователей, сессий и встреч совпало.
- При проверке RAG через OpenRouter `openai/text-embedding-3-large` небольшая заметка проиндексировалась за 1,6 с с учётом опроса статуса. Подготовка заняла 9,2 с и вернула ссылку на нужный материал.
- Реальные очки, реальные OAuth-провайдеры и GBrain требуют отдельных прогонов. Синтетический замер даёт исходную точку и ещё не даёт распределение задержек, оценку точности говорящих или стоимость на целевых сценариях.

## Несколько экземпляров и синхронизация контекста

Все экземпляры одного окружения используют общую PostgreSQL, одинаковые ключи шифрования интеграций и одинаковый `OPENROUTER_RPS` (по умолчанию 100). Лимит учитывает каждое начало HTTP-запроса, включая распознавание речи, эмбеддинги и генерацию. Ожидание входит в таймаут операции. Ответ 429 откладывает следующие запросы всех экземпляров на `Retry-After` или на `OPENROUTER_429_BACKOFF_MS`. При недоступной базе запрос к провайдеру завершается ошибкой.

Для двух реплик локально выполните следующие команды с Docker Compose 2.24.4+. Сервис migrate применяет миграции один раз до запуска приложения. Каждая реплика получает свой порт на loopback.

```sh
docker compose -f compose.yaml -f compose.scale.yaml up -d --build --scale app=2
docker compose -f compose.yaml -f compose.scale.yaml port --index 1 app 8000
docker compose -f compose.yaml -f compose.scale.yaml port --index 2 app 8000
```

Направьте HTTP и WebSocket через балансировщик. Для многошагового входа по номеру Telegram и интерактивной пагинации списка диалогов используйте привязку клиента к экземпляру. После потери этого экземпляра начните вход или выбор диалога заново.

Фоновый импорт обрабатывает выбранные личные чаты, связанные с контактом владельца. Страница истории и позиция чтения сохраняются одной транзакцией. `TELEGRAM_CONTEXT_PAGE_SIZE` задаёт размер страницы, `TELEGRAM_CONTEXT_CONCURRENCY` ограничивает число параллельных фоновых чтений на экземпляр. На пустой очереди воркер ждёт до `TELEGRAM_CONTEXT_POLL_MS` до следующей проверки. Событие бизнес-бота сразу ставит выбранный чат в очередь, даже пока импортируется архив. Если за последние 24 часа получен webhook этого чата, резервная сверка выполняется через `TELEGRAM_CONTEXT_REFRESH_MS` (по умолчанию 5 минут). Без такого события после загрузки истории интервал проверки новых сообщений задаёт `TELEGRAM_CONTEXT_HEAD_MS` (по умолчанию 10 секунд). `TELEGRAM_CONTEXT_REFRESH_MS` задаёт возраст сохранённого сообщения, после которого оно подлежит проверке на правки и удаление. На время FloodWait откладывается весь соответствующий аккаунт. `TELEGRAM_CONTEXT_LEASE_MS` ограничивает время обработки одной страницы.

Готовая автоматическая подготовка повторно проверяет разрешённые источники каждые `CONTEXT_REFRESH_SECONDS` до начала встречи. Если состав источников и содержимое материалов прежние, готовая сводка используется повторно. При временной ошибке интервал между попытками увеличивается до пяти минут. Устройство очереди и точка расширения описаны в [заметке об архитектуре](context-transport.md).

Каждая реплика одновременно обрабатывает до `ASSISTANT_WORKER_CONCURRENCY` запросов из разных live-сессий (по умолчанию 4, диапазон 1–64). Внутри каждой сессии запросы обрабатываются последовательно даже при нескольких экземплярах сервера. Суммарное число активных запросов зависит от количества экземпляров, пропускной способности распознавания речи и лимитов OpenRouter.

Воркер лайва продлевает аренду активного запроса. После потери воркера другая реплика может продолжить работу по истечении `ASSISTANT_REQUEST_LEASE_MS`. При сохранении события PostgreSQL уведомляет реплики о номере сессии. Реплика с открытым WebSocket проверяет доступ и читает новые события из журнала. После восстановления подписки она догружает пропущенные события. Резервную сверку задаёт `ASSISTANT_EVENT_POLL_MS` (по умолчанию 30 секунд). Если в переменных окружения осталось прежнее значение 1000, установите 30000, чтобы сократить число фоновых проверок.

Для подписки нужна одна дополнительная постоянная связь с PostgreSQL на экземпляр бэка. По умолчанию используется `DATABASE_URL`. Если приложение ходит через пул в режиме транзакций, задайте `ASSISTANT_LISTEN_DATABASE_URL` с прямым подключением или пулом в режиме сессий к той же базе. Перед обновлением реплик примените миграции.

При переходе с версии, которая при старте возвращала все live-задания в очередь, остановите прежние экземпляры перед запуском новой группы. Последующие рестарты этой версии используют аренду заданий.

Когда live и фоновые задачи одновременно ждут доступ к OpenRouter, серверы пропускают до трёх live-запросов, затем один фоновый. Общий лимит скорости и пауза после HTTP 429 действуют для всех реплик.

Вход в WebSocket очков ограничен 30 попытками в минуту на авторизованное устройство или аккаунт на экземпляр. Общий лимит первичных попыток с одного TCP-адреса задаёт `ASSISTANT_HANDSHAKE_PEER_LIMIT` (6000 в минуту по умолчанию). Для закрытого бэка этим адресом может быть прокси клиента. Настраивайте индивидуальный сетевой лимит на доверенном входном прокси.

`SPEAKER_ENCODER_WORKERS` задаёт число локальных ONNX-обработчиков на экземпляр (по умолчанию 1). Каждый загружает отдельную копию модели. `SPEAKER_ENCODER_QUEUE_SIZE` ограничивает число ожидающих запросов (по умолчанию 16). Одно место зарезервировано для live-аудио. Перед увеличением числа обработчиков измерьте задержку и потребление CPU и памяти. Причины исчерпания очереди и времени ожидания фиксируются в логе `speaker_encoder_capacity`.

### Live Telegram notifications

Apply the Prisma migrations before starting replicas. Each backend can own up to
`TELEGRAM_LIVE_CONNECTIONS_PER_REPLICA` selected-chat sessions (default 64).
Set it to 0 to use history polling only. Add replicas for additional live capacity.
Repeated connection failures back off per session with jitter, up to about six
minutes. Accounts outside that capacity use the existing history workers. The shared outbound
RPC admission budget still applies across the deployment.

A database lease assigns a session to one listener. Incoming text from eligible
selected dialogs feeds the existing notification tables and glasses stream.
History workers keep a separate cursor per dialog and reconcile after reconnect,
including media enrichment. Push delivery never advances the history cursor.
A Telegram FloodWait pauses outbound RPCs for the affected login. Delivery latency
during an outage depends on Telegram retaining the messages and allowing history
requests when connectivity resumes.

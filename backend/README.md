# Голосовой ассистент для Telegram

Сервер на **NestJS** предоставляет HTTP API и WebSocket для очков, Telegram Mini App и других отдельно поставляемых клиентов. Клиент отправляет аудиофреймы с микрофона через WebSocket. В основном режиме `AUDIO_BACKEND=openrouter` backend собирает реплику в WAV, распознаёт её через OpenRouter STT (`OPENROUTER_STT_MODEL`, по умолчанию `elevenlabs/scribe-v2`), затем отправляет транскрипт текстовой модели `OPENROUTER_MODEL` для ответа с историей диалога. Текст ответа приходит токенами по тому же WebSocket. TTS и RAG не используются. Локальный Whisper сохранён как опциональный режим `AUDIO_BACKEND=whisper`. API-ключ OpenRouter хранится только на сервере.

## Ветки и демостенд

Локальное демо использует ветку `dev` обоих репозиториев. Для новой задачи создайте отдельную ветку от актуальной `dev` и направьте pull request в `dev`. Запускайте общий стенд командой `make up` из каталога `client/`, когда оба checkout переключены на `dev`.

## Архитектура

- `src/config/` — проверка и доступ к переменным окружения;
- `src/transcription/` — экспортируемый `WhisperService` для файловой транскрибации и realtime-клиент Whisper;
- `src/llm/` — `OpenRouterService`: STT через OpenRouter Transcriptions API, потоковая генерация текста и выбор функций через tool calling;
- `src/agent/` — `AgentService` оркестрирует команду и инструменты, `ToolRegistry` хранит подключённые функции;
- `src/voice/` — экспортируемый `VoiceService` объединяет транскрибацию и работу агента, не зависит от HTTP/WebSocket типов;
- `src/realtime/` — `realtime.gateway.ts` принимает WebSocket upgrade; `direct-audio-session.ts` собирает аудиореплики для прямого вызова модели; `realtime-session.ts` и `turn-responder.ts` обслуживают режим Whisper;
- `src/telegram/` — MTProto клиент, авторизация аккаунта и Telegram-инструменты;
- `tests/` — тесты HTTP пайплайна и live WebSocket обмена.

## Запуск через Docker Compose

Нужны Docker Compose и ключ OpenRouter.

```sh
cp .env.example .env
```

Добавьте `OPENROUTER_API_KEY` в `.env`, затем запустите:

```sh
docker compose up --build
```

Проверьте запуск командой `curl --fail http://localhost:8000/api/health`. В `.env.example` выбран `AUDIO_BACKEND=openrouter`: запускается только backend, локальный контейнер Whisper не требуется. Укажите действующий ключ **OpenRouter**, URL `https://openrouter.ai/api/v1`, STT-модель (`OPENROUTER_STT_MODEL`, по умолчанию `elevenlabs/scribe-v2`) и текстовую модель в `OPENROUTER_MODEL`. Ключ другого шлюза, включая AtmoRouter, для этого URL не подходит.

Для локального STT задайте `AUDIO_BACKEND=whisper` и запустите `docker compose --profile whisper up --build`. Whisper работает в контейнере Speaches на CPU; модель хранится в volume `whisper-models`. Первый запрос может занять больше времени из-за загрузки модели.

Образ Whisper собирается из `docker/speaches` на закреплённом CPU-образе. В нём исправлена гонка VAD: завершённый буфер заменяется до обработки следующего аудиофрейма, чтобы одна фраза не отправлялась на транскрибацию дважды. Также исправлена проверка `prefix_padding_ms=0`, чтобы настройки VAD и запрет генерации ответа внутри Speaches применялись корректно, и включено автоопределение языка. `LOOPBACK_HOST_URL` нужен Speaches для внутренних запросов транскрибации. При обновлении базового образа скрипт проверяет ожидаемый исходный код и останавливает сборку при несовпадении.

В `.env` можно изменить:

```dotenv
OPENROUTER_API_KEY=...
OPENROUTER_BASE_URL=https://openrouter.ai/api/v1
OPENROUTER_MODEL=anthropic/claude-haiku-5.5
AUDIO_BACKEND=openrouter
WHISPER_MODEL_ID=Systran/faster-whisper-small
MAX_AUDIO_MB=25
TELEGRAM_API_ID=...
TELEGRAM_API_HASH=...
TELEGRAM_SESSION_ENCRYPTION_KEY=...
```

Для предложений о встречах из Telegram Business модель задаётся отдельно в `TELEGRAM_INVITATION_MODEL`. В примере окружения выбран `anthropic/claude-haiku-5.5`; настройки окна диалога и тайм-аута находятся рядом в блоке `TELEGRAM_INVITATION_*` файла `.env`. Для обработки локальными правилами задайте `TELEGRAM_INVITATION_MODE=rules`. [Распознавание и API предложений](docs/backend-foundation-api.md#выбор-встречи-и-участников)

Для Telegram добавьте `TELEGRAM_API_ID` и `TELEGRAM_API_HASH` из Telegram API settings. Сгенерируйте ключ шифрования сессий командой `openssl rand -base64 32` и добавьте его как `TELEGRAM_SESSION_ENCRYPTION_KEY`; сохраните ключ и не меняйте его, иначе существующие сессии нельзя будет расшифровать. PostgreSQL хранит несколько сессий; Telegram StringSession шифруется AES-256-GCM, клиент получает отдельный bearer-токен на 30 дней. Клиентский контракт авторизации, WebSocket и ручных Telegram-запросов находится в [`docs/client-api.md`](docs/client-api.md).

Исходящие запросы к Telegram Bot API и MTProto проходят через общую очередь допуска. Общий лимит для всех реплик — один слот каждые 50 мс (20 запросов/с). Короткий запрос через `TelegramApiAdmission` получает слот или время до следующей попытки. Таймер работает в Node.js и на время ожидания освобождает соединение с PostgreSQL. Доставку фоновых задач чтения диалогов и контактов определяет `TelegramReadQueue`; сейчас его реализует `TelegramSessionStore`. При подключении брокера адаптер должен сохранять защиту от повторной постановки, повторную доставку при сбое и проверку актуальности подтверждения воркера. Сетевые ответы могут приходить параллельно. Локальные ожидающие вызовы существуют до остановки процесса, а повтор фоновых задач после перезапуска обеспечивают их очереди в БД.

`OPENROUTER_BASE_URL` можно поменять на совместимый API. В режиме `openrouter` шлюз должен поддерживать `POST /audio/transcriptions` и текстовый Chat Completions API. Для GPU в режиме локального Whisper настройте Speaches под своё CUDA окружение.

## Локальный запуск NestJS

Нужен Node.js 20+ и Docker Compose для PostgreSQL. Создайте `.env` из `.env.example`, задайте `OPENROUTER_API_KEY` и секрет `POSTGRES_PASSWORD` (синхронизируйте его с `DATABASE_URL` и `DATABASE_URL_DOCKER`), затем установите зависимости:

```sh
test -f .env || cp .env.example .env
npm ci
```

Запустите NestJS в watch-режиме одной командой:

```sh
npm run dev:local
```

Проверьте запуск командой `curl --fail http://localhost:8000/api/health`. Скрипт поднимает PostgreSQL, применяет миграции и запускает NestJS. При `AUDIO_BACKEND=whisper` он также запускает Whisper в Docker. Для локального Whisper используется `WHISPER_BASE_URL=http://127.0.0.1:8001/v1`. Остановите NestJS через `Ctrl+C`; контейнер Whisper, если он запускался, можно остановить отдельно:

```sh
npm run dev:stop
```

## API

### Проверка встречи

После запуска локального сервера выполните команды в другом терминале из корня проекта.

```sh
curl --fail http://localhost:8000/api/health
npm run build
npm run smoke:meeting -- --local --next-hint
```

Сценарий создаёт временный аккаунт в локальной PostgreSQL, отправляет текст во встречу и запрашивает подсказку по WebSocket. Для генерации нужен действующий ключ OpenRouter. Чтобы проверить голос, передайте короткую запись PCM16 mono и её частоту, например `npm run smoke:meeting -- --local --pcm speech.pcm --sample-rate 16000 --next-hint`. Сценарий удаляет свои тестовые данные при завершении. [Параметры и проверки стенда](docs/backend-operations.md)

Новый путь для SDK — `/api/assistant/live`: `session.start` → `input_audio_buffer.append` → `input_audio_buffer.commit` → `response` с `text` и `transcript` для принятой аудиореплики. Он требует `usr_`/`dev_` токен. Формат и восстановление описаны в [`docs/assistant-packets-api.md`](docs/assistant-packets-api.md). Автоматическая проверка reconnect, повторов фреймов и границ доступа: `npm run test:api` (внешние модели в тестах подставные).

Пакетный путь для очков: [`docs/assistant-packets-api.md`](docs/assistant-packets-api.md). Авторизованный WebSocket `/api/assistant/live` принимает завершённые реплики PCM16 16/24 кГц или готовый текст и возвращает текстовую подсказку. Сессии, очередь и результаты сохраняются в БД: reconnect восстанавливает события по курсору, повтор пакета с тем же ID не запускает новую обработку. Клиент отвечает за переподключение и хранение ещё не принятых пакетов. Режим рассчитан на один процесс backend и сохранённый volume; RAG и материалы пока отложены.

Первый этап переговорного ассистента предоставляет вход в Telegram Mini App по проверенному `initData` или через Google, привязку очков по коду, настройки, людей и встречи с целями. Контракт реализованных ручек: [`docs/backend-foundation-api.md`](docs/backend-foundation-api.md). Для Mini App задайте `TELEGRAM_BOT_TOKEN`; для Google — `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`. Данные приложения и MTProto-сессии хранятся в PostgreSQL, схема управляется Prisma Migrate. Для локальной разработки поднимите БД командой `docker compose up -d postgres`; NestJS подключается по `DATABASE_URL`.

Через API клиент может выбрать событие Google Calendar или принять предложение из Telegram Business, сопоставить участников с карточками и подготовить справку по разрешённым личным чатам и выбранным документам Drive. Запись встречи в основной календарь требует отдельного разрешения и подтверждения времени. Для подключения календаря задайте `GOOGLE_TOKEN_ENCRYPTION_KEY` и зарегистрируйте точный callback из `GOOGLE_REDIRECT_URI`. [Настройка вебхука, Picker и API подготовки](docs/backend-foundation-api.md#выбор-встречи-и-участников)

Google OAuth начинается и завершается в одном браузере с HttpOnly cookie `SameSite=Lax`. Размещайте клиент и API на одном сайте либо проксируйте `/api` с callback через origin клиента. Для запросов между разными origin одного сайта укажите `credentials: "include"` и точный origin клиента в `CORS_ORIGINS`. Для подключения из Telegram используйте одноразовый код перехода `POST /api/auth/browser-handoff` → ввод кода во внешнем веб-клиенте → `POST /api/auth/browser-handoff/claim`. Это создаёт сессию того же пользователя перед Google OAuth.

`npm run test:api` собирает backend и проверяет HTTP/WebSocket-сценарии без внешних API.

Подробные контракты запросов и событий для клиентского приложения находятся в [`docs/client-api.md`](docs/client-api.md).

Другой NestJS-модуль может импортировать `VoiceModule` и внедрить `VoiceService`. Он предоставляет `transcribe(audio, signal)`, `answer(prompt, options, signal)` и комбинированный `respond(audio, options, signal)`. Функции принимают audio input общего вида и не зависят от Express или WebSocket.

В режиме `AUDIO_BACKEND=whisper` голосовой путь работает как агентный контур: локальный Whisper выдаёт транскрипт, OpenRouter выбирает функции, `AgentService` запускает их и передаёт результаты модели для финального ответа. Прямой аудиорежим формирует текстовые подсказки без исполнения Telegram-инструментов; существующие ручные Telegram HTTP-ручки сохранены. Интеграции добавляют функции в `ToolRegistry`, а не помещают логику сервиса в WebSocket gateway. Для изменяющих состояние функций предусмотрен флаг `confirmation: "required"`.

```ts
import { Injectable, Module } from "@nestjs/common";
import type { AudioInput } from "../transcription/audio.types";
import { VoiceModule } from "../voice/voice.module";
import { VoiceService } from "../voice/voice.service";

@Module({ imports: [VoiceModule] })
export class TelegramIntegrationModule {}

@Injectable()
export class TelegramVoiceHandler {
  constructor(private readonly voice: VoiceService) {}

  async *handle(audio: AudioInput, signal: AbortSignal) {
    yield* this.voice.respond(audio, {}, signal);
  }
}
```

Для локальной проверки задайте `VOICE_DIAGNOSTICS_ENABLED=true` и перезапустите бэк. По умолчанию диагностические маршруты отвечают HTTP 404.

`POST /api/voice` принимает multipart/form-data:

- `audio` — в прямом режиме `wav` или `mp3`; в режиме Whisper также `webm`, `m4a`, `mp4`, `ogg` и `flac`;
- `model` — необязательный ID модели OpenRouter;
- `system_prompt` — необязательная инструкция;
- `conversation` — необязательная JSON-история из сообщений `user` и `assistant`.

`/api/voice/live` — WebSocket для JSON событий. Клиент отправляет `configure`, затем `input_audio_buffer.append` с base64 PCM16 24 кГц mono фреймами. В режиме `openrouter` backend возвращает `transcript` после STT и затем `assistant_token` с ответом; `transcript_delta` доступен только в режиме локального Whisper. HTTP `POST /api/voice` возвращает SSE `transcript`, затем `token`/`done` или `error`.

`GET /api/health` показывает `audioBackend`, текстовую `defaultModel`, `transcriptionModel`, наличие ключа (`openrouterConfigured`) и `whisperEndpoint` (`null` для режима OpenRouter). Это проверка конфигурации приложения, а не доступности внешнего провайдера или валидности ключа.

Для передачи аудио клиент открывает WebSocket-сессию. В режиме `openrouter` backend определяет границы фрагментов простым порогом громкости RMS и паузой 700 мс, ограничивая фрагмент 12 секундами. Каждый фрагмент отправляется отдельным STT запросом; это не потоковое распознавание пословно и не полноценный речевой VAD: шум может вызывать ложные границы. `input_audio_buffer.commit` вручную завершает текущий фрагмент; `stop` отправляет оставшееся аудио и дожидается ответов. В режиме локального Whisper границы определяет его VAD, доступны транскрипции и агентные события `tool_call`, `tool_result`, `approval_required`.

## Приватность

В режиме `AUDIO_BACKEND=openrouter` **аудио отправляется в OpenRouter STT**, полученный текст сохраняется как транскрипт и передаётся текстовой модели OpenRouter вместе с историей диалога. В режиме `whisper` аудио распознаётся локальным STT, а в OpenRouter уходят текст транскрипции, история и описания доступных функций. Пакетная очередь временно хранит принятое аудио в БД до завершения или ошибки; результаты сохраняются для восстановления. Для локального доступа приложение привязывает опубликованный Docker порт к `127.0.0.1`.

### Проверка говорящих с эталоном Scribe

Для одной тестовой встречи задайте на бэкенде `SCRIBE_REFERENCE_MEETING` равным её UUID. При обычной калибровке в этой встрече бэкенд выбирает 4–5 секунд речи из принятых окон и сохраняет образец с отпечатком. Образец попадает в профиль аккаунта только при выборе сохранения для следующих встреч. Старые профили продолжают работать по отпечатку.

При транскрибации через OpenRouter с `elevenlabs/scribe-v2` образец и 500 мс тишины добавляются перед пакетом. Итог собирается из слов после границы с пересчётом времени. Неполная разметка или слово на границе приводит к повтору на оригинальном аудио. Диагностическая дорожка привязана ко времени микрофона. В другой встрече образец не передаётся без переключения UUID.

Голосовые из разрешённых групп участвуют в проверке уже привязанного Telegram-контакта по сообщениям, поступившим в очередь групповых уведомлений. Считаются отдельные записи одного отправителя, проверенные по исходному сообщению в группе. Профиль создаётся при согласии минимум пяти разных записей, ручной профиль сохраняет приоритет. В тестовой встрече автоматическая подпись контакта требует согласующихся совпадений в двух разных аудиопакетах. Подтвердить участника вручную можно по реплике.

### Gmail on glasses

Enable **Gmail API** in the Google Cloud project used by this backend. In Google Auth Platform → Data Access, add `https://www.googleapis.com/auth/gmail.readonly` and `https://www.googleapis.com/auth/gmail.send`. Keep the existing web OAuth client, callback (`/api/auth/google/callback`), client secret and stable `GOOGLE_TOKEN_ENCRYPTION_KEY`. Apply Prisma migrations before starting the updated API.

During external-app testing, add the Google account to the project's test users. Google can expire offline refresh tokens after seven days while an external consent screen is in testing. Public distribution with restricted Gmail scopes requires the applicable Google verification process. [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes) · [Refresh token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)

In Bullshift, open **Integrations → Gmail → Connect Gmail**. Calendar, Drive and Google sign-in keep separate connection flows. Companion shows a one-time confirmation code in the system browser to finish the connection in the app. The backend stores the mailbox credential encrypted. It uses the configured language model for summaries and reply suggestions. Opening a message on the glasses does not change its Gmail unread label.

#### Use Gmail in workspace knowledge

In **Integrations → Gmail**, turn on **Use Gmail in workspace knowledge**. This applies to the connected mailbox independently of its glasses notification settings. A background worker imports message text from received, sent and archived mail, skipping spam, trash, drafts and attached files. The first import is paginated and can take time on a large mailbox. Subsequent sync uses Gmail history. The integration displays the indexed count and sync state.

Each email is a document with a Gmail source label. Enabled messages are searchable in account Memory and are eligible for meeting hints without being added to the meeting. The per-document switch excludes an email from retrieval. Disabling mailbox knowledge, disconnecting the mailbox, or detecting a revoked grant removes its indexed documents and passages. Enabling it again starts a new import.

### Notion shared pages

Create a public Notion OAuth integration with **Read content** enabled. Register the callback for the environment where the backend runs and configure these backend variables:

- `NOTION_CLIENT_ID` and `NOTION_CLIENT_SECRET` from the Notion integration.
- `NOTION_REDIRECT_URI` matching the registered callback, for example `https://api.bullshift.live/api/integrations/notion/callback`.
- `NOTION_TOKEN_ENCRYPTION_KEY`, a persistent base64-encoded 32-byte secret (generate with `openssl rand -base64 32`).

Apply the Prisma migrations and restart the backend. In Bullshift, open Integrations → Notion, authorize the shared pages, then enter the confirmation code in the originating workspace. Successful scans schedule the next check five minutes later. In a meeting, use Add material → Add from knowledge base to attach an individual page. Disconnecting removes indexed Notion documents from the workspace.

Run the provider-fixture integration test against a disposable, migrated PostgreSQL database with `MCP_TEST_DATABASE_URL` set: `npm run build && node --test tests/notion-knowledge.test.cjs`.

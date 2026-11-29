# Контракт frontend-клиента

Актуальный контракт переговорного ассистента для Telegram Mini App: [аккаунты, Google OAuth, Calendar, привязка очков и встречи](backend-foundation-api.md). Устойчивые SDK-сессии и восстановление после разрывов описаны в [пакетном контракте](assistant-packets-api.md). Ниже — диагностический голосовой WebSocket и MTProto-ручки.

Документ нужен, чтобы начать разработку браузерного клиента голосового ассистента. Клиент подключается по WebSocket, стримит микрофон и показывает транскрипцию и текстовый ответ. При `AUDIO_BACKEND=openrouter` собранные речевые фрагменты сначала транскрибируются OpenRouter STT, затем текст передаётся текстовой модели и приходит финальное событие транскрипции. При `AUDIO_BACKEND=whisper` доступны потоковые распознанные фразы и голосовые Telegram-инструменты. Для `/api/voice/live` backend ведёт контекст в пределах WebSocket-соединения; клиент передаёт последние реплики при новом подключении.

## Подключение и жизненный цикл экрана

Endpoint:

```text
ws://<backend-host>:8000/api/voice/live
wss://<backend-host>/api/voice/live
```

Для клиента на `localhost:5173` backend по умолчанию доступен на `http://localhost:8000`. В dev режиме задайте базовый URL backend в клиентской конфигурации; для WebSocket замените `http` на `ws`, а `https` на `wss`. Backend разрешает HTTP-запросы с `http://localhost:5173` и `http://127.0.0.1:5173`; другие origins задаются через `CORS_ORIGINS`.

Протокол — JSON поверх WebSocket; binary frames не поддерживаются.

Состояния интерфейса:

1. `connecting` — сокет подключается, пользователь ещё не говорит.
2. `waiting_for_ready` — клиент отправил `configure`, ждёт `ready`.
3. `listening` — можно отправлять аудиофреймы с микрофона.
4. `processing` — модель обрабатывает аудиофрагмент и формирует ответ; в режиме Whisper перед этим выполняется STT. Пользователь может продолжать говорить.
5. `stopping` — микрофон остановлен, клиент ждёт обработку последнего фрагмента, ответы и `session_done`. В прямом режиме ожидать `transcript` не нужно.
6. `error` — показать сообщение из `error`; завершить текущую запись и предложить переподключиться.

Для первой версии достаточно одной кнопки «Начать / остановить», ленты реплик пользователя и ассистента и индикатора состояния. Один WebSocket обслуживает одну запись; после `session_done` или закрытия сокета для новой записи создаётся новое соединение.

## Типы сообщений

```ts
export type ChatMessage = {
  role: "user" | "assistant";
  content: string;
};

export type ClientMessage =
  | {
      type: "configure";
      model?: string;
      system_prompt?: string;
      conversation?: ChatMessage[];
      /** Opaque token from telegram.auth.authorized; store in secure client storage. */
      telegram_session_token?: string;
    }
  | { type: "input_audio_buffer.append"; audio: string }
  /** Manual fragment boundary; direct audio mode only. */
  | { type: "input_audio_buffer.commit" }
  | { type: "input.text"; text: string }
  | { type: "tool.approval"; id: string; approved: boolean }
  | { type: "telegram.auth.status"; session_token?: string }
  | { type: "telegram.auth.send_code"; phone: string }
  | {
      type: "telegram.auth.verify_code";
      challenge_id: string;
      code: string;
      password?: string;
    }
  | { type: "telegram.auth.logout"; session_token: string }
  | { type: "stop" };

export type ServerEvent =
  | { type: "ready"; audio_backend?: "openrouter" }
  | { type: "speech_started" }
  | { type: "speech_stopped" }
  | { type: "transcript_delta"; item_id: string; text: string }
  | { type: "transcript"; item_id: string; text: string }
  | { type: "assistant_started" }
  | { type: "assistant_token"; text: string }
  | { type: "assistant_done" }
  | { type: "session_done" }
  | { type: "error"; message: string }
  | { type: "tool_call"; id: string; name: string; arguments: unknown }
  | {
      type: "tool_result";
      id: string;
      name: string;
      result?: unknown;
      error?: string;
    }
  | { type: "approval_required"; id: string; name: string; arguments: unknown }
  | { type: "telegram.auth.status"; configured: boolean; authorized: boolean; user?: TelegramUser }
  | { type: "telegram.auth.code_sent"; challenge_id: string; delivery: string }
  | { type: "telegram.auth.password_required"; challenge_id: string }
  | { type: "telegram.auth.authorized"; session_token: string; user: TelegramUser }
  | { type: "telegram.auth.disconnected" }
  | { type: "telegram.auth.error"; message: string };

export type TelegramUser = {
  id: string;
  username?: string;
  firstName?: string;
};
```

Клиенту следует игнорировать неизвестные `type`, чтобы новые события backend не ломали старую версию UI.

## Настройка сессии

После `WebSocket.onopen` отправить `configure` один раз и не начинать запись до `ready`:

```json
{
  "type": "configure",
  "model": "anthropic/claude-haiku-5.5",
  "system_prompt": "Отвечай кратко на русском языке.",
  "conversation": [
    { "role": "user", "content": "Привет" },
    { "role": "assistant", "content": "Привет! Чем помочь?" }
  ]
}
```

Все поля кроме `type` необязательны. Для использования серверной модели лучше не передавать `model`; в режиме `openrouter` это текстовая модель для ответа, а STT-модель задаётся через `OPENROUTER_STT_MODEL` только на backend. `telegram_session_token` применяется только при `AUDIO_BACKEND=whisper`; режим OpenRouter не подключает голосовые Telegram-действия. Ручные HTTP-ручки Telegram продолжают работать.

| Поле | Формат и ограничение | Если пропущено |
| --- | --- | --- |
| `model` | строка, до 160 символов | Модель OpenRouter из конфигурации backend. |
| `system_prompt` | строка, до 4000 символов | Системная инструкция backend по умолчанию. |
| `conversation` | массив до 20 сообщений; `content` до 12000 символов | Пустая история. |
| `telegram_session_token` | строка-токен из `telegram.auth.authorized`, до 128 символов | Голосовая сессия без доступа к Telegram-действиям. |

В режиме Whisper токен привязывает команды этой WebSocket-сессии к одному Telegram-аккаунту. Backend проверяет его при настройке и повторно проверяет активность перед Telegram-действиями. Не передавайте Telegram `StringSession` на клиент: токен хранится в защищённом хранилище устройства и отправляется только по HTTPS/WSS.

Клиент хранит историю самостоятельно. В режиме Whisper добавлять пользовательскую реплику при получении финального `transcript`, ответ ассистента — после `assistant_done`. В прямом режиме `openrouter` после обработки целого аудиофрагмента приходит финальный `transcript` с распознанной фразой; добавьте её в историю, затем добавьте ответ после `assistant_done`. Сервер также пополняет свою историю и передаёт предыдущие реплики модели при обработке последующих фрагментов в том же WebSocket-сеансе. Ручной `input.text` известен клиенту и добавляется при отправке. Передавать в `conversation` последние не более 20 сообщений.

## Стриминг аудио

Клиент захватывает mono аудио с микрофона, приводит его к **PCM signed 16-bit little-endian, 24 000 Hz, mono**, кодирует каждый небольшой аудиофрейм отдельно в base64 и отправляет:

```json
{ "type": "input_audio_buffer.append", "audio": "<base64 PCM16>" }
```

Это сырые PCM-данные без WAV/MP3 заголовка. Если AudioContext даёт другой sample rate, frontend должен пересэмплировать сигнал до 24 кГц. Для преобразования `Float32` в PCM16: ограничить sample диапазоном `[-1, 1]`, отрицательные значения умножить на `32768`, неотрицательные — на `32767`, записать little-endian.

Отправлять аудиофреймы только после `ready` и пока сокет открыт. Сервер ограничивает размер одного WebSocket-сообщения 256 КиБ и суммарный размер записи значением `MAX_AUDIO_MB` (по умолчанию 25 МБ). Для браузерного клиента отправляйте небольшие фреймы, а не всю запись одним сообщением.

В режиме `openrouter` backend использует простой порог RMS и паузу 700 мс, собирая фрагменты до 12 секунд. Это не полноценный VAD и не протокол Gemini Live: шум может влиять на разбиение. Собранный фрагмент отправляется отдельным запросом в STT, а полученный текст — отдельным запросом текстовой модели. Можно вручную завершить текущий фрагмент сообщением `{ "type": "input_audio_buffer.commit" }`, сохранив соединение. В режиме Whisper границы определяет его VAD. Клиент использует `speech_started` и `speech_stopped` как UI-индикаторы, а не как команду отправить или сбросить аудио.

Прямой диагностический режим принимает до четырёх реплик одновременно с учётом обрабатываемой. Если очередь заполнена, новая реплика не принимается и приходит `error`; нужно дождаться ответа и повторить реплику. Восстановления этой очереди после разрыва нет: для надёжной доставки используйте `/api/assistant/live` из пакетного контракта.

### Остановка записи

1. Остановить захват микрофона.
2. В режиме Whisper отправить короткий хвост тишины в том же PCM16 формате, чтобы STT закрыл последнюю фразу. В прямом режиме хвост не обязателен: `stop` завершает оставшийся аудиофрагмент сразу.
3. Отправить `{ "type": "stop" }`.
4. Продолжать принимать серверные события до `session_done` или закрытия WebSocket.

После `stop` аудио больше не отправлять. Соединение завершает backend; для следующей записи открыть новое.

## Обработка серверных событий

| `type` | Действие frontend |
| --- | --- |
| `ready` | Перейти в `listening`, начать захват и отправку аудио. |
| `speech_started` | Показать индикатор «Слушаю речь». |
| `speech_stopped` | Показать индикатор обработки аудиофрагмента. |
| `transcript_delta` | Создать/обновить черновик реплики по `item_id`, дописав `text`. |
| `transcript` | Заменить черновик с тем же `item_id` полным `text`; добавить эту фразу в клиентскую историю пользователя. |
| `assistant_started` | Создать пустую реплику ассистента и начать накапливать ответ. |
| `assistant_token` | Дописать `text` к активной реплике ассистента. |
| `assistant_done` | Зафиксировать собранный ответ в истории; показать, что ответ готов. |
| `session_done` | Закрыть UI-сессию записи и вернуть кнопку в исходное состояние. |
| `error` | Остановить микрофон, показать `message`, завершить текущую запись. |
| `tool_call`, `tool_result` | События действий агента; можно показать как статус выполнения действия. |
| `approval_required` | Показать пользователю действие и дождаться решения. |

`transcript_delta` приходит только в режиме Whisper. Финальный `transcript` приходит и в режиме Whisper, и в прямом режиме `openrouter`. В прямом режиме это целая распознанная фраза после обработки аудиофрагмента; промежуточные слова не транслируются. У разных речевых отрезков разные `item_id`. Все `transcript_delta` для одного ID накапливаются в одной реплике; `transcript` для этого ID заменяет черновой текст финальным. Не создавать отдельное сообщение на каждый delta.

В режиме Whisper, если пришёл `approval_required`, клиент отправляет по этому же WebSocket ответ:

```json
{ "type": "tool.approval", "id": "<id из approval_required>", "approved": true }
```

При отказе отправить `"approved": false`. `id` нужно вернуть без изменений. До решения пользователя обработка действия приостановлена. Перед отправкой сообщения нужно явно показать адресата и текст из `arguments` и запросить подтверждение; не подтверждать отправку автоматически.

Для каждого `assistant_started` создаётся новый ответ. `assistant_token` относится к текущему ответу до `assistant_done`. Фразы и ответы могут чередоваться: не считать транскрипт новой записью только потому, что в это время ещё стримится предыдущий ответ.

### Последовательность остановки

```text
Клиент → configure
Сервер → ready
Клиент → input_audio_buffer.append × N
Сервер → speech_started / speech_stopped
Сервер → transcript_delta (только Whisper), transcript (Whisper или после обработки аудио OpenRouter)
Сервер → assistant_started / assistant_token × N / assistant_done
Клиент → stop (в Whisper предварительно тишина PCM16)
Сервер → assistant_* для последнего фрагмента; transcript только в Whisper
Сервер → session_done, закрывает WebSocket
```

## Ошибки и восстановление

Ошибка приходит JSON-событием:

```json
{ "type": "error", "message": "Человекочитаемое описание ошибки" }
```

Показать `message`, остановить локальный захват микрофона и перевести интерфейс в состояние ошибки. После ошибки сервер может сразу закрыть сокет. `session_done` — штатное завершение, обычно с кодом закрытия `1000`; при ошибке возможны коды `1008`, `1009` или `1011`. Обработчик `close` должен в любом случае освобождать микрофон и аудио-ресурсы.

## Авторизация Telegram (WebSocket, режим Whisper)

В режиме `AUDIO_BACKEND=whisper` Telegram-вход проходит через отдельные JSON-команды по тому же WebSocket `/api/voice/live`; микрофон для входа не нужен. Эти сообщения можно отправлять до `configure`, поэтому экран настроек может авторизоваться независимо от голосовой сессии.

Проверить конфигурацию backend и, при наличии, состояние токена:

```json
{ "type": "telegram.auth.status", "session_token": "..." }
```

`session_token` необязателен. Backend вернёт `telegram.auth.status` с `configured`, `authorized` и `user`; без токена `authorized` будет `false`.

Запросить код Telegram:

```json
{ "type": "telegram.auth.send_code", "phone": "+79990000000" }
```

Ответ:

```json
{ "type": "telegram.auth.code_sent", "challenge_id": "...", "delivery": "telegram_app" }
```

`delivery` может быть `telegram_app`, `email` или `sms`.

Передать код:

```json
{ "type": "telegram.auth.verify_code", "challenge_id": "...", "code": "12345" }
```

Если включена двухэтапная проверка, backend вернёт `telegram.auth.password_required` с тем же `challenge_id`. Повторите проверку с паролем:

```json
{ "type": "telegram.auth.verify_code", "challenge_id": "...", "code": "12345", "password": "..." }
```

После входа backend отправляет:

```json
{
  "type": "telegram.auth.authorized",
  "session_token": "<opaque bearer token>",
  "user": { "id": "123456789", "username": "example", "firstName": "Alex" }
}
```

Клиент сохраняет `session_token` в защищённом хранилище приложения. Это токен доступа к Telegram-аккаунту; не писать его в логи и не передавать в URL. Сам MTProto StringSession остаётся на backend и в БД хранится зашифрованным. Bearer token действует 30 дней, после чего пользователь проходит авторизацию заново.

При подключении голосовой сессии передать `telegram_session_token` в `configure`. Для следующей сессии клиент повторно передаёт его. При отсутствии токена голосовой диалог работает без Telegram-действий.

Для выхода отправить `{ "type": "telegram.auth.logout", "session_token": "..." }`; ответ — `telegram.auth.disconnected`. Любая ошибка авторизации приходит как `telegram.auth.error` с полем `message`.

## Авторизация Telegram (HTTP)

Для экранов и клиентов, которым удобнее обычный HTTP flow, есть те же auth-операции. При входе bearer-токен передаётся в JSON-ответе verify; для защищённых запросов ниже используется `Authorization: Bearer <session_token>`.

### `GET /api/telegram/status`

Без токена возвращает, настроены ли Telegram API credentials и `authorized: false`. С токеном в `Authorization` показывает его аккаунт.

```json
{
  "configured": true,
  "authorized": true,
  "user": { "id": "123456789", "username": "example", "firstName": "Alex" }
}
```

### `POST /api/telegram/auth/send-code`

```json
{ "phone": "+79990000000" }
```

Ответ: `{ "status": "code_sent", "challenge_id": "...", "delivery": "telegram_app" }`.
`delivery` может быть `telegram_app`, `email` или `sms`.

### `POST /api/telegram/auth/verify-code`

```json
{ "challenge_id": "...", "code": "12345" }
```

Для 2FA сервер ответит `{ "status": "password_required", "challenge_id": "..." }`; повторите запрос, добавив `password`. Успешный ответ содержит `status: "authorized"`, `session_token` и `user`.

### `DELETE /api/telegram/session`

Требует заголовок `Authorization: Bearer <session_token>`. Отзывает только эту сессию и возвращает `{ "status": "disconnected" }`.

## Ручные Telegram-действия (HTTP)

Эти ручки дают UI доступ к Telegram без голосовой команды. Все они требуют `Authorization: Bearer <session_token>`.

### `GET /api/telegram/dialogs?limit=100`

Список последних диалогов аккаунта. `limit` от 1 до 200, по умолчанию 100.

```json
[
  { "id": "-1001234567890", "title": "Новости", "username": "news", "type": "channel" },
  { "id": "123456789", "title": "Alex", "username": "alex", "type": "user" }
]
```

### `GET /api/telegram/search?q=alex&limit=20`

Поиск чатов, групп, каналов и контактов. `q` обязателен (от 2 символов), `limit` от 1 до 50. Результат — массив объектов диалога с `id`, `title`, опциональным `username` и `type`.

### `GET /api/telegram/messages/recent?chats=news&chats=team&limit=20`

Загрузить последние сообщения из 1–10 диалогов. `chats` можно повторять или передать список через запятую; `limit` от 1 до 50 на каждый диалог. Результат содержит массив объектов `{ chat, messages }`, где сообщение имеет `id`, `date`, `text` и опциональный `senderId`. Не найденные или неоднозначные диалоги возвращаются отдельным элементом с `error` и возможными `candidates`.

### `POST /api/telegram/messages`

Для обычной отправки из UI нужно показать пользователю адресата и текст и дождаться явного подтверждения. Затем отправить:

```json
{
  "recipient": "@alex",
  "message": "Привет! Будешь сегодня?",
  "confirmed": true
}
```

Успешный ответ: `{ "sent": true, "messageId": 43, "recipient": "@alex", "date": "2026-11-24T09:31:00.000Z" }`.

## Команда без голоса по WebSocket

Если клиент уже открыл голосовой WebSocket, ручную текстовую команду можно отправить через тот же канал:

```json
{ "type": "input.text", "text": "Сделай выжимку последних сообщений из Новости и Команда" }
```

В режиме Whisper она проходит через того же ассистента и инструменты, что и распознанная речь. Прямой аудиорежим поддерживает текстовый ответ на `input.text`, но не Telegram-действия и `tool.approval`. Backend не получает сырые enum/event-объекты EvenHub SDK. Клиент переводит жесты в семантические действия: остановить микрофон — отправить `stop`; отправить ручную команду — `input.text`; подтвердить/отклонить действие — `tool.approval`; открыть или просмотреть диалог — вызвать соответствующую HTTP-ручку. Точное назначение жестов на эти действия остаётся на клиенте, отдельный WebSocket для жестов не нужен.

При отправке `input.text` клиент сразу отображает эту реплику и добавляет её в локальную историю; сервер вернёт события ответа ассистента, но отдельное событие `transcript` для ручного текста не отправляет.

## Рекомендуемый порядок общения клиента с backend

Для прямого аудио: проверьте `GET /api/health`, откройте `/api/voice/live`, отправьте `configure`, дождитесь `ready`, передавайте PCM-фреймы и показывайте `assistant_token` до `assistant_done`. При остановке отправьте `stop` и дождитесь `session_done`. Для сессий очков с авторизацией, сохранением и reconnect используйте [пакетный протокол](assistant-packets-api.md).

Следующий порядок Telegram-команд по голосовому WebSocket относится к режиму **Whisper**; в прямом режиме используйте сохранённые ручные HTTP-ручки Telegram:

1. При запуске вызвать `GET /api/telegram/status` или отправить `telegram.auth.status` по WebSocket. Если Telegram не авторизован, отправить `telegram.auth.send_code`, затем `telegram.auth.verify_code` и сохранить выданный `session_token` в защищённом хранилище.
2. Для live-режима открыть `/api/voice/live`, отправить `configure` с историей и `telegram_session_token`, дождаться `ready` и только после этого начать микрофон.
3. Для голоса отправлять аудиофреймы; в прямом режиме сервер собирает их в целый фрагмент и только затем отправляет модели. Для ручной команды без аудио отправить `input.text` в ту же сессию. Обновлять UI по транскрипции, `assistant_token` и `assistant_done`.
4. Для просмотра диалогов или истории вызывать HTTP GET с `Authorization: Bearer <session_token>`. Для ручной отправки вызвать `POST /api/telegram/messages` только после явного подтверждения в UI.
5. Если ассистент просит подтвердить Telegram-отправку, показать адресата и текст, затем вернуть `tool.approval` с тем же `id`. Жест подтверждения/отклонения на клиенте вызывает этот шаг.

Для ручных HTTP-запросов используйте базовый URL backend. Запросы с JSON должны иметь `Content-Type: application/json`; защищённые запросы также передают `Authorization: Bearer <session_token>`. При ошибке сервер возвращает стандартный NestJS JSON с `statusCode` и `message`; показывайте `message` пользователю.

## Небольшой пример клиентского обработчика

```ts
const ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/api/voice/live`);

ws.onopen = () => {
  ws.send(JSON.stringify({ type: "configure", conversation: history.slice(-20) }));
};

ws.onmessage = ({ data }) => {
  const event = JSON.parse(data) as ServerEvent;
  switch (event.type) {
    case "ready":
      startMicrophone();
      break;
    case "transcript_delta":
      appendTranscript(event.item_id, event.text);
      break;
    case "transcript":
      replaceTranscript(event.item_id, event.text);
      history.push({ role: "user", content: event.text });
      break;
    case "assistant_started":
      startAssistantMessage();
      break;
    case "assistant_token":
      appendAssistantText(event.text);
      break;
    case "assistant_done":
      history.push({ role: "assistant", content: currentAssistantText() });
      break;
    case "error":
      showError(event.message);
      stopMicrophone();
      break;
    case "session_done":
      cleanupSession();
      break;
  }
};
```

`startMicrophone`, обновление DOM и хранение текущего текста здесь намеренно оставлены frontend-реализации.

## Остальные endpoints

Для запуска frontend можно использовать `GET /api/health`; он возвращает `status`, `openrouterConfigured`, `audioBackend`, `defaultModel` и `whisperEndpoint` (`null` для прямого режима). `openrouterConfigured` подтверждает наличие ключа, а не его валидность или доступность внешнего сервиса. Основной голосовой сценарий использует только WebSocket. `POST /api/voice` для загрузки готового файла и SSE в первом frontend-сценарии не требуется.


В режиме `AUDIO_BACKEND=openrouter` WAV/MP3 отправляется в OpenRouter STT (по умолчанию `elevenlabs/scribe-v2`), а распознанный текст — в текстовую модель OpenRouter. В режиме Whisper транскрипцию выполняет локальный сервис. Для HTTP `POST /api/voice` оба режима возвращают SSE `transcript` (распознанная реплика), затем `token`, `done` или `error`; OpenRouter STT поддерживает WAV/MP3, остальные кодеки доступны только в режиме локального Whisper. Это пакетная обработка фрагмента, не потоковое распознавание по мере прихода микрофонных фреймов.

## Входящие Telegram-сообщения на очках

Клиент передаёт bearer-токен привязанного устройства. Базовый путь — `/api/glasses/telegram-notifications`.

- `GET /` возвращает до 30 открытых уведомлений из разрешённых личных и групповых чатов. Для обработанного голосового сообщения поле `text` содержит расшифровку. Элементы содержат идентификатор, отправителя, текст, `revision` и массив `quick_replies`. Бэкенд ставит генерацию в очередь при получении текста или расшифровки. Пока идёт генерация, массив пуст.
- `GET /stream` передаёт элементы как SSE-события `telegram.message`. При переподключении клиент объединяет повторные события по `id`.
- `POST /:id/options` с пустым объектом возвращает сохранённые варианты или ожидает завершения генерации. При временной недоступности возвращает HTTP 503. Для основного ответа и альтернатив бэкенд передаёт модели до 16 примеров исходящих сообщений владельца из этого диалога. При скудной истории модель получает инструкцию использовать нейтральный тон. Ответ содержит идентификатор черновика `id`, основной текст и массив `options` для выбора.
- После выбора пользователя `POST /:id/reply` принимает `{quick_reply, revision}` или `{draft_id, text}`. При неопределённом результате повторяют тот же запрос с тем же текстом.
- `POST /:id/dismiss` скрывает уведомление.

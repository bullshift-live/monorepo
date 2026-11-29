# Frontend client contract

The current negotiation assistant contract for the Telegram Mini App covers [accounts, Google OAuth, Calendar, glasses pairing, and meetings](backend-foundation-api.md). The [packet protocol](assistant-packets-api.md) covers persistent SDK sessions and reconnect recovery. This document covers the diagnostic voice WebSocket and MTProto endpoints.

Use this guide to build a browser client for the voice assistant. The client connects over WebSocket, streams microphone audio, and displays the transcript and text response. With `AUDIO_BACKEND=openrouter`, OpenRouter STT transcribes each assembled speech segment before the text model receives it. The server emits a final transcript event. With `AUDIO_BACKEND=whisper`, the client receives streaming transcription and can access voice-controlled Telegram tools. For `/api/voice/live`, the backend keeps context for the current WebSocket connection. The client supplies recent turns on a new connection.

## Connection and screen lifecycle

Endpoint:

```text
ws://<backend-host>:8000/api/voice/live
wss://<backend-host>/api/voice/live
```

For a client on `localhost:5173`, the backend defaults to `http://localhost:8000`. In development mode, set the backend base URL in the client configuration. For WebSockets, use `ws` for `http` and `wss` for `https`. The backend permits HTTP requests from `http://localhost:5173` and `http://127.0.0.1:5173`. Configure other origins in `CORS_ORIGINS`.

The protocol uses JSON over WebSocket. It does not support binary frames.

The interface has six states.

1. `connecting` — The socket is connecting. The user has not started speaking.
2. `waiting_for_ready` — The client has sent `configure` and is waiting for `ready`.
3. `listening` — The client can send audio frames from the microphone.
4. `processing` — The model processes a speech segment and generates a response. Whisper mode runs STT first. The user can keep speaking.
5. `stopping` — The microphone is stopped. The client waits for the final segment to be processed, responses to arrive, and `session_done`. In direct mode, it does not need to wait for `transcript`.
6. `error` — Show the message from `error`, finish the current recording, and offer to reconnect.

The first version only needs a Start/Stop button, a feed of user and assistant turns, and a status indicator. Each WebSocket handles one recording. After `session_done` or a socket close, create a new connection for the next recording.

## Message types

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

Ignore unknown `type` values so new backend events do not break older clients.

## Session configuration

Send `configure` once after `WebSocket.onopen`. Wait for `ready` before recording.

```json
{
  "type": "configure",
  "model": "anthropic/claude-haiku-5.5",
  "system_prompt": "Reply briefly in English.",
  "conversation": [
    { "role": "user", "content": "Hello" },
    { "role": "assistant", "content": "Hello! How can I help?" }
  ]
}
```

Every field except `type` is optional. Omit `model` to use the server default. In `openrouter` mode, it selects the text model that produces the response. Set the STT model through `OPENROUTER_STT_MODEL` on the backend only. `telegram_session_token` applies only when `AUDIO_BACKEND=whisper`. OpenRouter mode does not enable voice-controlled Telegram actions. Manual Telegram HTTP endpoints remain available.

| Field | Format and limit | Default when omitted |
| --- | --- | --- |
| `model` | String, up to 160 characters | The OpenRouter model from the backend configuration. |
| `system_prompt` | String, up to 4000 characters | The default backend system prompt. |
| `conversation` | An array of up to 20 messages. `content` is limited to 12000 characters. | Empty history. |
| `telegram_session_token` | Token string from `telegram.auth.authorized`, up to 128 characters | A voice session without access to Telegram actions. |

In Whisper mode, the token binds commands in this WebSocket session to one Telegram account. The backend validates it on configuration and checks that it is still active before Telegram actions. Keep the Telegram `StringSession` on the server. Store the client token in secure device storage and send it only over HTTPS or WSS.

The client maintains its own history. In Whisper mode, add a user turn on the final `transcript` and add the assistant response after `assistant_done`. In direct `openrouter` mode, the server emits the final `transcript` with the recognized phrase after processing a complete audio segment. Add it to history, then add the response after `assistant_done`. The server also updates its own history and passes preceding turns to the model for subsequent segments in the same WebSocket session. The client already knows the text of manual `input.text` and adds it when sending. Pass at most the latest 20 messages in `conversation`.

## Audio streaming

Capture mono audio from the microphone and convert it to **signed 16-bit little-endian PCM at 24,000 Hz, mono**. Encode each small audio frame separately in base64 and send the following message.

```json
{ "type": "input_audio_buffer.append", "audio": "<base64 PCM16>" }
```

Send raw PCM data without a WAV or MP3 header. If the AudioContext uses another sample rate, resample the signal to 24 kHz in the frontend. To convert `Float32` to PCM16, clamp each sample to `[-1, 1]`, multiply negative samples by `32768` and non-negative samples by `32767`, then write in little-endian order.

Send audio frames only once `ready` has arrived and while the socket is open. The server limits each WebSocket message to 256 KiB and the total recording to `MAX_AUDIO_MB` (25 MB by default). Browser clients should send small frames instead of the entire recording in one message.

In `openrouter` mode, the backend uses a simple RMS threshold and a 700 ms pause to collect segments of up to 12 seconds. It uses neither full VAD nor the Gemini Live protocol, so noise can affect segmentation. The server sends each completed segment as a separate STT request and the resulting text as a separate request to the text model. You can manually close the current segment with `{ "type": "input_audio_buffer.commit" }` while keeping the socket open. In Whisper mode, Whisper VAD determines segment boundaries. Treat `speech_started` and `speech_stopped` as UI indicators rather than instructions to send or discard audio.

The direct diagnostic mode accepts up to four concurrent utterances, including the one being processed. When the queue fills, a new utterance is rejected and the server emits `error`. Wait for the response and repeat the utterance. This queue cannot be restored after a disconnect. Use `/api/assistant/live` from the packet protocol for reliable delivery.

### Stopping a recording

1. Stop microphone capture.
2. In Whisper mode, send a short tail of silence in the same PCM16 format so STT can close the last phrase. In direct mode, the tail is optional because `stop` immediately closes the remaining audio segment.
3. Send `{ "type": "stop" }`.
4. Continue receiving server events until `session_done` or until the WebSocket closes.

Send no more audio after `stop`. The backend closes the connection. Open a new connection for the next recording.

## Handling server events

| `type` | Frontend action |
| --- | --- |
| `ready` | Enter `listening`, then start capturing and sending audio. |
| `speech_started` | Show a listening indicator. |
| `speech_stopped` | Show that the audio segment is being processed. |
| `transcript_delta` | Create or update the draft turn for `item_id` by appending `text`. |
| `transcript` | Replace the draft with the same `item_id` with the complete `text`, then add it to the client-side user history. |
| `assistant_started` | Create an empty assistant turn and start accumulating the response. |
| `assistant_token` | Append `text` to the active assistant turn. |
| `assistant_done` | Save the assembled response in history and show that it is ready. |
| `session_done` | Close the recording session in the UI and reset the button. |
| `error` | Stop the microphone, show `message`, and end the current recording. |
| `tool_call`, `tool_result` | Agent action events. Optionally show action progress. |
| `approval_required` | Show the action to the user and wait for a decision. |

`transcript_delta` is sent only in Whisper mode. The final `transcript` is sent in Whisper and in direct `openrouter` mode. Direct mode returns the complete recognized phrase after processing the audio segment without streaming intermediate words. Different speech segments have different `item_id` values. Collect all `transcript_delta` events for an ID into one turn, then replace the draft with the final `transcript` for that ID. Do not create a separate message for each delta.

In Whisper mode, respond to `approval_required` on the same WebSocket.

```json
{ "type": "tool.approval", "id": "<id from approval_required>", "approved": true }
```

To reject, send `"approved": false`. Return the `id` unchanged. Action processing pauses pending the user's decision. Before sending a message, explicitly show the recipient and the text from `arguments` and request confirmation. Never approve sending automatically.

Create a new response for each `assistant_started`. Subsequent `assistant_token` events belong to that response until `assistant_done`. User phrases and responses can interleave. A transcript does not indicate a new recording just because the previous response is still streaming.

### Stop sequence

```text
Client → configure
Server → ready
Client → input_audio_buffer.append × N
Server → speech_started / speech_stopped
Server → transcript_delta (Whisper only), transcript (Whisper or after OpenRouter audio processing)
Server → assistant_started / assistant_token × N / assistant_done
Client → stop (send PCM16 silence first in Whisper mode)
Server → assistant_* for the last segment, transcript only in Whisper mode
Server → session_done, then closes the WebSocket
```

## Errors and recovery

Errors arrive as JSON events.

```json
{ "type": "error", "message": "Human-readable error description" }
```

Show `message`, stop local microphone capture, and put the UI into the error state. The server may immediately close the socket after an error. `session_done` indicates a normal finish, usually with close code `1000`. Errors can close the socket with `1008`, `1009`, or `1011`. The `close` handler must always release the microphone and audio resources.

## Telegram authorization over WebSocket in Whisper mode

With `AUDIO_BACKEND=whisper`, Telegram sign-in uses separate JSON commands on the same `/api/voice/live` WebSocket. Sign-in does not require a microphone. The client can send these messages before `configure`, so the settings screen can authorize independently of a voice session.

Check the backend configuration and the token status, if a token is available.

```json
{ "type": "telegram.auth.status", "session_token": "..." }
```

`session_token` is optional. The backend returns `telegram.auth.status` with `configured`, `authorized`, and `user`. Without a token, `authorized` is `false`.

Request a Telegram code.

```json
{ "type": "telegram.auth.send_code", "phone": "+79990000000" }
```

The server returns the following response.

```json
{ "type": "telegram.auth.code_sent", "challenge_id": "...", "delivery": "telegram_app" }
```

`delivery` can be `telegram_app`, `email`, or `sms`.

Send the code.

```json
{ "type": "telegram.auth.verify_code", "challenge_id": "...", "code": "12345" }
```

If two-step verification is enabled, the backend returns `telegram.auth.password_required` with the same `challenge_id`. Retry verification with the password.

```json
{ "type": "telegram.auth.verify_code", "challenge_id": "...", "code": "12345", "password": "..." }
```

After sign-in, the backend sends the following event.

```json
{
  "type": "telegram.auth.authorized",
  "session_token": "<opaque bearer token>",
  "user": { "id": "123456789", "username": "example", "firstName": "Alex" }
}
```

Save `session_token` in secure app storage. It grants access to the Telegram account, so keep it out of logs and URLs. The MTProto StringSession remains on the backend and is encrypted in the database. The Bearer token is valid for 30 days, after which the user must sign in again.

When connecting a voice session, send `telegram_session_token` in `configure`. Send it again for each subsequent session. Without a token, voice dialogue still works without Telegram actions.

To log out, send `{ "type": "telegram.auth.logout", "session_token": "..." }`. The server responds with `telegram.auth.disconnected`. Authorization errors arrive as `telegram.auth.error` with a `message` field.

## Telegram authorization over HTTP

The same authorization operations are available for screens and clients using HTTP. The verify endpoint returns the Bearer token in a JSON response. For protected requests below, send `Authorization: Bearer <session_token>`.

### `GET /api/telegram/status`

Without a token, the endpoint reports whether Telegram API credentials are configured and returns `authorized: false`. With a token in `Authorization`, it shows the associated account.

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

The response is `{ "status": "code_sent", "challenge_id": "...", "delivery": "telegram_app" }`.
`delivery` can be `telegram_app`, `email`, or `sms`.

### `POST /api/telegram/auth/verify-code`

```json
{ "challenge_id": "...", "code": "12345" }
```

When 2FA is required, the server returns `{ "status": "password_required", "challenge_id": "..." }`. Retry the request with `password`. A successful response includes `status: "authorized"`, `session_token`, and `user`.

### `DELETE /api/telegram/session`

Requires the `Authorization: Bearer <session_token>` header. Revokes only this session and returns `{ "status": "disconnected" }`.

## Manual Telegram actions over HTTP

These endpoints give the UI access to Telegram without a voice command. All require `Authorization: Bearer <session_token>`.

### `GET /api/telegram/dialogs?limit=100`

Lists the account's recent chats. `limit` ranges from 1 to 200 and defaults to 100.

```json
[
  { "id": "-1001234567890", "title": "News", "username": "news", "type": "channel" },
  { "id": "123456789", "title": "Alex", "username": "alex", "type": "user" }
]
```

### `GET /api/telegram/search?q=alex&limit=20`

Searches chats, groups, channels, and contacts. `q` is required and must contain at least 2 characters. `limit` ranges from 1 to 50. The response is an array of chat objects with `id`, `title`, optional `username`, and `type`.

### `GET /api/telegram/messages/recent?chats=news&chats=team&limit=20`

Retrieves recent messages from 1–10 chats. Repeat `chats` or pass a comma-separated list. `limit` ranges from 1 to 50 per chat. The response is an array of `{ chat, messages }` objects. Each message has `id`, `date`, `text`, and optional `senderId`. Missing or ambiguous chats receive their own item with `error` and possible `candidates`.

### `POST /api/telegram/messages`

For manual sending from the UI, show the recipient and text to the user and wait for explicit confirmation before sending the request.

```json
{
  "recipient": "@alex",
  "message": "Hi! Will you be there today?",
  "confirmed": true
}
```

A successful response is `{ "sent": true, "messageId": 43, "recipient": "@alex", "date": "2026-11-24T09:31:00.000Z" }`.

## Text commands over WebSocket

If the client already has a voice WebSocket open, it can send a manual text command over the same channel.

```json
{ "type": "input.text", "text": "Summarize the recent messages in News and Team." }
```

In Whisper mode, the same assistant and tools handle both text commands and recognized speech. Direct audio mode supports text responses to `input.text` without Telegram actions or `tool.approval`. The backend does not receive raw EvenHub SDK enums or event objects. Map gestures to semantic actions in the client. Send `stop` to stop the microphone, `input.text` to issue a manual command, and `tool.approval` to confirm or reject an action. Call the relevant HTTP endpoint to open or view a chat. The client chooses which gestures trigger these actions and can use the existing WebSocket.

After sending `input.text`, display that turn immediately and add it to local history. The server returns assistant response events without a separate `transcript` for the manual input.

## Recommended client workflow

For direct audio, check `GET /api/health`, open `/api/voice/live`, send `configure`, and wait for `ready`. Send PCM frames and display `assistant_token` updates until `assistant_done`. When stopping, send `stop` and wait for `session_done`. For authenticated glasses sessions with persistence and reconnect recovery, use the [packet protocol](assistant-packets-api.md).

The following Telegram workflow over the voice WebSocket applies to **Whisper** mode. In direct mode, use the existing manual Telegram HTTP endpoints.

1. On startup, call `GET /api/telegram/status` or send `telegram.auth.status` over WebSocket. If Telegram is not authorized, send `telegram.auth.send_code`, then `telegram.auth.verify_code`, and store the returned `session_token` securely.
2. For live mode, open `/api/voice/live` and send `configure` with history and `telegram_session_token`. Wait for `ready` before starting the microphone.
3. Send audio frames for voice input. In direct mode the server assembles them into a complete segment before calling the model. For a text command, send `input.text` in the same session. Update the UI from transcription events, `assistant_token`, and `assistant_done`.
4. To view chats or history, use HTTP GET with `Authorization: Bearer <session_token>`. To send manually, call `POST /api/telegram/messages` only after explicit confirmation in the UI.
5. If the assistant requests approval for a Telegram message, show the recipient and text, then return `tool.approval` with the same `id`. The client's confirm or reject gesture triggers this step.

Use the backend base URL for manual HTTP requests. JSON requests must include `Content-Type: application/json`. Protected requests also require `Authorization: Bearer <session_token>`. On error, the server returns standard NestJS JSON with `statusCode` and `message`. Display `message` to the user.

## Example client handler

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

The frontend supplies `startMicrophone`, DOM updates, and storage for the current text.

## Other endpoints

Use `GET /api/health` when starting the frontend. It returns `status`, `openrouterConfigured`, `audioBackend`, `defaultModel`, and `whisperEndpoint` (`null` in direct mode). `openrouterConfigured` indicates that a key is set and does not validate it or check upstream availability. The main voice workflow uses WebSocket only. The initial frontend scenario does not need `POST /api/voice` for file uploads and SSE.


With `AUDIO_BACKEND=openrouter`, the backend sends WAV or MP3 to OpenRouter STT (`elevenlabs/scribe-v2` by default), then passes the transcript to the OpenRouter text model. In Whisper mode, the local service transcribes audio. For HTTP `POST /api/voice`, both modes send an SSE `transcript` event with the recognized phrase followed by `token`, `done`, or `error` events. OpenRouter STT supports WAV and MP3. Other codecs are available only in local Whisper mode. The server transcribes a complete segment instead of streaming speech recognition as microphone frames arrive.

## Incoming Telegram messages on glasses

Send the paired device's Bearer token. The base path is `/api/glasses/telegram-notifications`.

- `GET /` returns up to 30 open notifications from authorized private and group chats. For a processed voice message, `text` contains the transcript. Items contain an ID, sender, text, `revision`, and a `quick_replies` array. The backend queues reply generation when it receives text or a transcript. The array is empty while generation runs.
- `GET /stream` emits items as `telegram.message` SSE events. After reconnecting, merge repeated events by `id`.
- `POST /:id/options` with an empty object returns saved options or waits for generation. It returns HTTP 503 when temporarily unavailable. For the main reply and alternatives, the backend gives the model up to 16 examples of the owner's outgoing messages in that chat. If little history is available, the prompt asks for a neutral tone. The response contains draft `id`, the main text, and an `options` array.
- After the user chooses, `POST /:id/reply` accepts `{quick_reply, revision}` or `{draft_id, text}`. If the outcome is unknown, repeat the same request with the same text.
- `POST /:id/dismiss` hides the notification.

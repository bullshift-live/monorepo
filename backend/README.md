# Bullshift backend

The **NestJS** server provides an HTTP API and WebSocket connections for Even G2, the Telegram Mini App, and other independently deployed clients. Clients send microphone frames over WebSocket. With `AUDIO_BACKEND=openrouter`, the backend assembles a WAV turn, transcribes it using OpenRouter STT (`OPENROUTER_STT_MODEL`, default `elevenlabs/scribe-v2`), and passes the transcript and conversation history to the text model set by `OPENROUTER_MODEL`. The voice diagnostics stream response tokens over the same socket. Local Whisper is available with `AUDIO_BACKEND=whisper`. The OpenRouter API key stays on the server.

## Branches and demo environment

The local demo uses the `dev` branch of both repositories. Start each task from the latest `dev` and open a pull request against `dev`. With both checkouts on `dev`, run `make up` from `client/` to start the shared environment.

## Architecture

- `src/config/` validates environment variables and exposes configuration.
- `src/transcription/` exports `WhisperService` for file transcription and provides a real-time Whisper client.
- `src/llm/` provides `OpenRouterService` for transcription, streamed text generation, and tool selection.
- `src/agent/` contains `AgentService`, which orchestrates commands and tools, and `ToolRegistry`, which stores registered functions.
- `src/voice/` exports `VoiceService`, which combines transcription and agent execution independently of HTTP and WebSocket types.
- `src/realtime/` handles WebSocket upgrades in `realtime.gateway.ts`. `direct-audio-session.ts` assembles audio turns for the direct model path. `realtime-session.ts` and `turn-responder.ts` handle Whisper mode.
- `src/telegram/` contains the MTProto client, account authorization, and Telegram tools.
- `tests/` covers the HTTP pipeline and live WebSocket exchange.

## Run with Docker Compose

You need Docker Compose and an OpenRouter key.

```sh
cp .env.example .env
```

Add `OPENROUTER_API_KEY` to `.env` and start the stack.

```sh
docker compose up --build
```

Check startup with `curl --fail http://localhost:8000/api/health`. The example selects `AUDIO_BACKEND=openrouter`, so the API runs without the optional local Whisper container. Supply a valid **OpenRouter** key for `https://openrouter.ai/api/v1`. Set the speech model in `OPENROUTER_STT_MODEL` (default `elevenlabs/scribe-v2`) and the text model in `OPENROUTER_MODEL`. A key issued by another gateway, including AtmoRouter, will not work with that URL.

For local transcription, set `AUDIO_BACKEND=whisper` and run `docker compose --profile whisper up --build`. Whisper runs on CPU in the Speaches container and stores the model in the `whisper-models` volume. The first request can take longer while the model loads.

The Whisper image uses a pinned CPU base image in `docker/speaches`. Its VAD patch replaces a completed buffer before processing the next audio frame so a turn cannot be submitted twice. It also handles `prefix_padding_ms=0` correctly, applies VAD settings, prevents Speaches from generating its own response, and enables automatic language detection. Speaches uses `LOOPBACK_HOST_URL` for internal transcription requests. The build stops if the base image source no longer matches what the patch expects.

Common settings in `.env` include the following.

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

Telegram Business meeting suggestions use `TELEGRAM_INVITATION_MODEL`. The example selects `anthropic/claude-haiku-5.5`. Configure the dialogue window and timeout in the same `TELEGRAM_INVITATION_*` block. Set `TELEGRAM_INVITATION_MODE=rules` to classify with local rules. [Invitation detection and API](docs/backend-foundation-api.md#meeting-and-participant-selection)

For Telegram, set `TELEGRAM_API_ID` and `TELEGRAM_API_HASH` from Telegram API settings. Generate a session encryption key with `openssl rand -base64 32` and assign it to `TELEGRAM_SESSION_ENCRYPTION_KEY`. Keep it stable so the backend can decrypt existing sessions. PostgreSQL stores multiple sessions. The Telegram StringSession uses AES-256-GCM encryption, and the client receives a separate Bearer token valid for 30 days. [Client authentication, WebSocket, and Telegram API](docs/client-api.md)

Telegram Bot API and MTProto requests share an admission queue. Across replicas, the queue grants one slot every 50 ms (20 requests per second). `TelegramApiAdmission` returns a slot or the time until the next attempt. A Node.js timer releases the PostgreSQL connection while waiting. `TelegramReadQueue` defines background delivery for dialog and contact reads, currently implemented by `TelegramSessionStore`. A broker adapter must preserve duplicate suppression, retry delivery after failure, and validate that a worker's acknowledgment is current. Network responses can arrive in parallel. In-process waiters end when the process stops, and database queues restore background work after a restart.

You can point `OPENROUTER_BASE_URL` at a compatible API. In `openrouter` mode, the gateway must support `POST /audio/transcriptions` and the text Chat Completions API. For GPU-based local Whisper, configure Speaches for your CUDA environment.

## Run NestJS locally

You need Node.js 20 or later and Docker Compose for PostgreSQL. Create `.env` from `.env.example`, set `OPENROUTER_API_KEY` and `POSTGRES_PASSWORD`, and make sure the password matches `DATABASE_URL` and `DATABASE_URL_DOCKER`. Install the dependencies.

```sh
test -f .env || cp .env.example .env
npm ci
```

Start NestJS in watch mode.

```sh
npm run dev:local
```

Check startup with `curl --fail http://localhost:8000/api/health`. The script starts PostgreSQL, applies migrations, and launches NestJS. With `AUDIO_BACKEND=whisper`, it also starts Whisper in Docker. The local endpoint is `WHISPER_BASE_URL=http://127.0.0.1:8001/v1`. Stop NestJS with `Ctrl+C`. To stop the supporting services, including Whisper if started, run the following command.

```sh
npm run dev:stop
```

## API

### Meeting smoke test

After starting the local server, run these commands in a second terminal from the backend root.

```sh
curl --fail http://localhost:8000/api/health
npm run build
npm run smoke:meeting -- --local --next-hint
```

The script creates a temporary account in local PostgreSQL, sends text to the meeting, and requests a hint through WebSocket. Generation requires a valid OpenRouter key. To exercise voice, pass a short PCM16 mono recording and its sample rate with `npm run smoke:meeting -- --local --pcm speech.pcm --sample-rate 16000 --next-hint`. The script removes its test data when it exits. [Environment settings and checks](docs/backend-operations.md)

The SDK streaming path at `/api/assistant/live` accepts `session.start`, `input_audio_buffer.append`, and `input_audio_buffer.commit`. It returns a `response` containing `text` and `transcript` for the accepted audio turn. Supply a `usr_` or `dev_` token. `npm run test:api` tests reconnects, frame retries, and access boundaries using model fixtures. [Packet format and recovery](docs/assistant-packets-api.md)

The authenticated WebSocket also accepts completed PCM16 turns at 16 or 24 kHz and ready-to-use text, and returns text hints. The database stores sessions, queued requests, and results. Reconnects restore events from a cursor. Resending a packet with the same ID does not trigger a second inference. The client handles reconnects and retains packets the server has yet to accept. [Glasses packet API](docs/assistant-packets-api.md)

The API supports Telegram Mini App sign-in with verified `initData`, Google sign-in, device pairing by code, settings, people, and meetings with goals. Set `TELEGRAM_BOT_TOKEN` for the Mini App and `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, and `GOOGLE_REDIRECT_URI` for Google. PostgreSQL stores application data and MTProto sessions. Prisma Migrate manages the schema. For local development, start PostgreSQL with `docker compose up -d postgres`. NestJS connects through `DATABASE_URL`. [Backend API contract](docs/backend-foundation-api.md)

The client can select a Google Calendar event or accept a Telegram Business suggestion, match attendees to contact profiles, and prepare a briefing using authorized personal chats and selected Drive documents. Publishing a meeting to the primary calendar requires separate permission and a confirmed time. To connect Calendar, set `GOOGLE_TOKEN_ENCRYPTION_KEY` and register the exact `GOOGLE_REDIRECT_URI` callback. [Webhook, Picker, and meeting preparation](docs/backend-foundation-api.md#meeting-and-participant-selection)

Google OAuth starts and finishes in the same browser with a `SameSite=Lax` HttpOnly cookie. Host the client and API on the same site or proxy `/api` and the callback through the client origin. For cross-origin requests on the same site, use `credentials: "include"` and add the exact client origin to `CORS_ORIGINS`. Installed Even Hub packages use an HTTP loopback origin with a dynamic port. Their sign-in code exchange and supported Bearer API calls use `credentials: "omit"`. To connect from Telegram, request a one-time handoff code with `POST /api/auth/browser-handoff` and redeem it in the external browser through `POST /api/auth/browser-handoff/claim`. This creates a session for the same account before Google OAuth.

`npm run test:api` builds the backend and tests HTTP and WebSocket flows with provider fixtures. [Client request and event contracts](docs/client-api.md)

Another NestJS module can import `VoiceModule` and inject `VoiceService`. The service provides `transcribe(audio, signal)`, `answer(prompt, options, signal)`, and `respond(audio, options, signal)`. These methods accept a shared audio input type and are independent of Express and WebSocket.

With `AUDIO_BACKEND=whisper`, local Whisper produces a transcript, OpenRouter selects tools, and `AgentService` runs them and sends the results to the model for a final answer. The direct audio path produces text hints without executing Telegram tools. Existing manual Telegram HTTP endpoints remain available. Integrations register functions in `ToolRegistry`. State-changing tools can set `confirmation: "required"`.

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

To enable the diagnostic routes locally, set `VOICE_DIAGNOSTICS_ENABLED=true` and restart the backend. By default those routes return HTTP 404.

`POST /api/voice` accepts multipart form data with the following fields.

- `audio` accepts WAV and MP3 in direct mode. Whisper mode also accepts WebM, M4A, MP4, OGG, and FLAC.
- `model` is an optional OpenRouter model ID.
- `system_prompt` is an optional instruction.
- `conversation` is optional JSON history containing `user` and `assistant` messages.

`/api/voice/live` accepts JSON events over WebSocket. Send `configure`, then `input_audio_buffer.append` with base64-encoded PCM16 mono frames at 24 kHz. In `openrouter` mode the backend emits `transcript` after STT, then `assistant_token` as it generates a response. `transcript_delta` is available only in local Whisper mode. HTTP `POST /api/voice` streams an SSE `transcript`, followed by `token` and `done` or by `error`.

`GET /api/health` reports `audioBackend`, `defaultModel`, `transcriptionModel`, `openrouterConfigured`, and `whisperEndpoint` (`null` in OpenRouter mode). It checks application configuration. It does not test provider availability or key validity.

For audio streaming, open a WebSocket session. In `openrouter` mode the diagnostic backend splits audio using an RMS volume threshold and a 700 ms pause, with a 12-second maximum per chunk. Each chunk goes to STT separately. Background noise can affect these boundaries. `input_audio_buffer.commit` closes the current chunk manually. `stop` submits remaining audio and waits for responses. In local Whisper mode, Whisper's VAD determines boundaries and the stream can include transcription and agent events such as `tool_call`, `tool_result`, and `approval_required`.

## Privacy

With `AUDIO_BACKEND=openrouter`, the server sends audio to OpenRouter STT and supplies the resulting transcript and conversation history to the configured text model through OpenRouter. In `whisper` mode, local Whisper transcribes the audio. The transcript, history, and available tool descriptions go to OpenRouter. The packet queue stores accepted audio in the database until processing completes or fails and retains results for recovery. Docker publishes the local port on `127.0.0.1`.

### Verify speakers with a Scribe reference sample

Set `SCRIBE_REFERENCE_MEETING` to the UUID of one test meeting. During ordinary calibration in that meeting, the backend selects four to five seconds of speech from accepted audio windows and stores the sample with a voiceprint. Saving it to the account profile requires choosing to use it in future meetings. Existing voiceprints remain usable.

When transcribing with `elevenlabs/scribe-v2` through OpenRouter, the backend prefixes the packet with the sample and 500 ms of silence. It builds the result from the words after the reference boundary and adjusts their timestamps. If word timing is incomplete or a word crosses the boundary, it retries with the original audio. The diagnostic track aligns with the microphone clock. The sample is used only for the configured meeting UUID.

Voice messages from authorized groups can help identify an already linked Telegram contact. The backend considers messages from the group notification queue and checks each distinct recording against its source message. It enrolls a profile when at least five separate recordings agree, while manually enrolled profiles take priority. In the test meeting, automatic speaker labeling requires consistent matches across two separate audio packets. A participant can also be identified manually from a turn.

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

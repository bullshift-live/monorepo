# Packet-based assistant from glasses to frontend to backend and back

## Connection and responsibilities

The glasses communicate with the Even app on the phone through the SDK. The phone's web app opens a secure WebSocket connection to the backend and sends audio or text. The backend returns **text**, which the frontend displays on the glasses. The `/api/assistant/live` endpoint works without retrieval-augmented generation (RAG). The meeting endpoint searches materials and meeting history as described in the [meeting contract](backend-foundation-api.md). With `AUDIO_BACKEND=openrouter`, the backend sends the assembled WAV file to OpenRouter STT, which defaults to `elevenlabs/scribe-v2`. It passes the transcript and previous turns to the OpenRouter text model. `AUDIO_BACKEND=whisper` uses local transcription.

The WebSocket remains open while the client can maintain the connection. The backend cannot turn on the phone's network, launch the Even app, or restore a lost socket on its own. After a network interruption, the frontend reconnects after 1, 2, 4, and 8 seconds, then backs off to a maximum of 30 seconds with slight random jitter. When the phone goes into the background, the connection depends on the operating system and Even app restrictions. A persistent background connection is not guaranteed.

## Opening or resuming a session

Connect to `wss://<host>/api/assistant/live` (`ws://localhost:8000/api/assistant/live` locally). Send the first message within 10 seconds.

```json
{ "type": "session.start", "access_token": "dev_..." }
```

Use a `usr_...` or `dev_...` token from the main API contract. Pass the token in the first message and keep it out of the URL. The server answers with this event.

```json
{ "type": "session.ready", "session_id": "<uuid>", "connection_id": "<uuid>", "status": "open", "expires_at": "..." }
```

Save `session_id` on the phone. `connection_id` changes on each connection and can help locate it in the logs. The server then replays saved events and sends `{ "type": "session.resumed", "session_id": "...", "last_event_id": 0 }`. The client can send packets once it receives that message.

Send this message to resume the same conversation.

```json
{ "type": "session.start", "access_token": "dev_...", "session_id": "<uuid>", "after_event_id": 42 }
```

Set `after_event_id` to the ID of the last event the client **processed and saved**. It must not exceed the IDs received from the server. Events share an increasing `event_id` sequence, and gaps are normal. Deduplicate displayed events by `event_id`. If client history is lost, pass 0 to retrieve the entire available feed. A session remains available for seven days after creation. Resuming an expired session or a session belonging to another user is rejected. For a device token, the server checks access every 10 seconds with a 5-second timeout. If a token is revoked or expires, the server closes the WebSocket with code 1008 and emits `error.code = session_revoked` within 15 seconds under normal operation. If the check fails, it returns `session_verification_unavailable` and code 1011. The user can resume the same session with a valid `usr_` token. A single device token allows up to two concurrent WebSockets per server instance. Additional connections receive `device_connection_limit_reached` and code 1008. It can take up to 60 seconds to detect a socket after a TCP disruption.

## Audio packets

### Individual SDK frames

Even Hub SDK 0.0.10 exposes microphone bytes in `event.audioEvent.audioPcm` as a `Uint8Array`. After `session.resumed`, the client can send binary messages to `/api/meetings/:meetingId/live` or `/api/assistant/live`. Each message contains one frame.

| Byte offset | Contents |
| --- | --- |
| 0 | Protocol version. Set to 1. |
| 1–16 | The utterance UUID's 16 bytes, in the order of the hexadecimal digit pairs in its string representation. |
| 17–18 | Frame number `seq`, unsigned 16-bit big-endian integer, from 0 to 999. |
| 19 onward | Signed 16-bit little-endian mono PCM at 16 kHz. Length must be even, from 2 bytes to 1 MiB within the utterance limit. |

The server returns the UUID in lowercase with hyphens in `audio.accepted`. Use this string as `request_id` when committing the utterance. After reconnecting, resend unacknowledged frames with their original UUIDs and sequence numbers. Commands and acknowledgments are sent as text JSON messages.

Clients using JSON encoding can send 16 or 24 kHz PCM with `input_audio_buffer.append`.

```json
{ "type": "input_audio_buffer.append", "request_id": "speech_003", "seq": 0, "sample_rate": 16000, "audio": "<base64 PCM16 mono>" }
```

Assign framing sequence numbers `seq` starting at 0 with no gaps within an utterance. Set the sample rate to match the SDK audio. The backend supports 16000 and 24000 Hz. After saving the frame to the database, the server responds with `{ "type": "audio.accepted", "request_id": "speech_003", "seq": 0, "duplicate": false, "committed": false }`.

Send this message at the end of an utterance, for example after stopping recording with the button.

```json
{ "type": "input_audio_buffer.commit", "request_id": "speech_003", "frame_count": 12 }
```

The backend checks that all frames 0–11 are available and assembles a WAV file. In `openrouter` mode, the WAV file is sent to OpenRouter STT, then the transcript is sent to the OpenRouter text model. In `whisper` mode, the backend calls local STT before sending the text to OpenRouter. Individual frames do not trigger model requests. Each complete utterance produces one `response` event when generation succeeds. A `transcript.final` event precedes it in a live meeting session. If frames are missing, the server rejects the commit and retains received frames while the client resends the missing ones. Each session can collect one unfinished utterance at a time, up to 1000 frames and 1 MiB of audio. The append limit is 1200 requests per minute per user.

After reconnecting, resend the same frame content with the same `request_id` and `seq`. Duplicates are ignored, and different content with the same sequence number is rejected. Frames survive a backend restart. Repeating a commit after it is accepted returns the status of the original request. If append responds with `committed: true`, the utterance has already been queued and does not need to be resent.

`{ "type": "input_audio_buffer.clear" }` removes unfinished frames and returns `audio.cleared`. Commit or clear remaining frames before `session.close`. The frontend determines the utterance boundaries, as this packet path does not perform automatic VAD.

### A complete utterance in one packet

The frontend assembles a complete utterance and sends it in a single message. Each packet is one assistant request. Splitting an utterance into arbitrary 20 ms microphone frames would cause each frame to be processed separately. The frontend determines the utterance boundaries through VAD or button-controlled recording.

```json
{
  "type": "input.audio",
  "request_id": "speech_001",
  "audio": "<base64 raw mono PCM16>",
  "sample_rate": 16000
}
```

Use signed little-endian mono PCM16 without a WAV header. Supported sample rates are 16000 and 24000 Hz. The decoded audio limit is 1 MiB. Decode LC3, MP3, WebM, and other formats in the frontend before sending them. The backend wraps the PCM in a WAV file. With `AUDIO_BACKEND=openrouter`, it sends the WAV file to `OPENROUTER_STT_MODEL` (`elevenlabs/scribe-v2` by default) and sends the resulting text to `OPENROUTER_MODEL`. Configure the key and model names on the backend. The optional Whisper mode uses the multilingual `WHISPER_MODEL_ID=Systran/faster-whisper-small` for Russian and English.

You can send text directly without audio input.

```json
{ "type": "input.text", "request_id": "speech_002", "text": "What should I clarify about the contract?" }
```

A `request_id` must be unique within the session and contain 1–80 characters consisting of Latin letters, digits, `_`, or `-`. Text can contain up to 12000 characters. Limits are 100 packets per standalone assistant session or 10,000 per live meeting session, 30 new submission attempts per minute per user, and up to 20 unfinished sessions per user.

The server acknowledges acceptance **after saving the packet in the database**.

```json
{ "type": "request.accepted", "request_id": "speech_001", "status": "queued", "duplicate": false }
```

Result to display on the glasses.

```json
{ "type": "response", "event_id": 43, "request_id": "speech_001", "transcript": "How long will delivery take?", "text": "Clarify the delivery timeline." }
```

`text` is the content to display on the glasses, limited to 300 characters. `transcript` has type `string | null`. For audio in `openrouter` mode it contains the text returned by the separate OpenRouter STT API. For `input.text` it contains the original input. In Whisper mode it contains the local transcription. The transcript and hint arrive after the assembled audio packet has been processed. Frames do not produce a separate live STT stream. The client can display `text` even when `transcript` is absent. On a recognition or model error, the backend saves `request.error` with `event_id`, `request_id`, and `message`. Use a new `request_id` to retry after a terminal error.

Packets in one session are processed as a dialogue. For each new request, the backend adds the last 10 successful `transcript` and response pairs to the context, up to 20 messages. Sessions are isolated. Meeting history and documents are not yet added to this context.

## Limits

Each WebSocket message frame can be up to 2 MiB. An utterance can contain up to 1 MiB of decoded mono PCM16, approximately 32.8 seconds at 16 kHz or 21.8 seconds at 24 kHz. Limits are 1000 frames per utterance, one unfinished utterance per session, 100 requests per standalone assistant session, or 10,000 per live meeting session. Up to 10 requests can be queued or processing in one session. When the queue fills, the server sends `error.code = assistant_queue_full`. Retry with the same `request_id` when there is room in the queue.

In a live meeting, the server takes responsibility for recognition after `request.accepted`. On a temporary network failure, HTTP 429, or 5xx, the main processor retries with the same audio and identifier after one second. The job is stored in the database. If recognition ultimately fails, the server records the error in diagnostics and completes the packet with an empty `response` and `hint_status: "no_hint"`. Insufficient credits have the separate code `stt_insufficient_credits`. A segment with no speech also produces an empty `response` with `hint_status: "no_hint"`.

Each account may have up to 20 sessions that are open or closing. WebSocket limits are 1200 frame appends per minute, a combined 30 commits and complete packets per minute, and 30 meeting actions per minute. The server returns `rate_limit_exceeded` when a rate is exceeded. Once the report is ready, a meeting WebSocket event with `redacted: true` retains its original ID and omits the `transcript`.

## Disconnects and remote processing

- A packet remains unaccepted until `request.accepted`. Save it in the frontend, for example in IndexedDB, and resend it after reconnecting with **the same request_id and contents**.
- Resending the packet returns `duplicate: true` and its current status (`queued`, `processing`, `completed`, or `failed`) without starting another request. The server rejects different contents with the same ID.
- Once the server accepts a packet, processing continues without a connected client. It clears the audio on completion or failure. The database retains the packet hash, the response and nullable `transcript` or the error, and the events.
- After a backend restart, unfinished requests in the database run again. If the process crashes after calling OpenRouter but before saving the result, it may repeat the upstream request. A crash can therefore incur more than one paid model call, although the feed records the result once.
- The server stores the queue and results in PostgreSQL. Restoring state after replacing a container requires the original PostgreSQL database. The current implementation assumes a single backend process.
- Disconnecting a socket leaves the logical session open. Send `session.close` to close it explicitly.

## Closing a session

```json
{ "type": "session.close" }
```

The session transitions to `closing` and rejects new packets. The backend finishes accepted requests, saves the results, and sends `{ "type": "session.closed", "event_id": 44 }`. The feed of a closed session can still be restored within the seven-day retention window. Create a new session for a new conversation. Calling `WebSocket.close()` only disconnects the transport.

The server answers `ping` with `pong` and uses WebSocket protocol ping/pong every 30 seconds. It disconnects slow clients with code 1013. Such clients must restore the feed after reconnecting. The server reports invalid formats as `{ "type": "error", "message": "..." }`.

## HTTP session management and feed recovery

Use the same `usr_` or `dev_` token in `Authorization: Bearer ...`.

- `POST /api/assistant/sessions` creates a session.
- `GET /api/assistant/sessions/:id` returns the status and expiration time.
- `GET /api/assistant/sessions/:id/events?after=42` returns up to 200 events after the cursor. Request the next page with the last `event_id` until the page contains fewer than 200 events.
- `POST /api/assistant/sessions/:id/close` closes the session explicitly.

When opening the WebSocket, pass the `session_id` created over HTTP. These sessions are independent of the meeting entity. Linking them to prepared meetings will be added separately.

## Verifying binary delivery

If the client repository is checked out alongside the backend, the integration test runs the client's `AudioTransport`, passes PCM through callbacks of different sizes, and checks the length and SHA-256 against the bytes received by the local STT stub. Run the commands from the backend directory with `DATABASE_URL` pointing to a separate test PostgreSQL database.

```sh
npm run db:migrate
npm run build
G2_CLIENT_TRANSPORT=../client/src/transport.ts node --test tests/meeting-live-http.test.cjs
```

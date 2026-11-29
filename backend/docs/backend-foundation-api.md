# Negotiation assistant backend: accounts, glasses, and meetings

> HTTP and WebSocket API for the glasses and a separately deployed client. Check the local server with `curl --fail http://localhost:8000/api/health`. After building the server, run `npm run smoke:meeting -- --local --next-hint` for an end-to-end meeting check. [Run NestJS locally](../README.md#run-nestjs-locally)

The main voice path assembles audio frames into a speech segment, transcribes it through OpenRouter STT, and sends the transcript to an OpenRouter text model for display on the glasses. The server's `OPENROUTER_STT_MODEL` defaults to `elevenlabs/scribe-v2`. This path uses OpenRouter rather than local Whisper. The server processes a batch of frames after commit, with no interim transcription. See the [packet WebSocket contract](assistant-packets-api.md) for audio transport and recovery.

This contract covers accounts, glasses pairing, meetings, materials, briefing generation, live sessions, reports, and drafts for the next meeting. A briefing uses the index of uploaded materials, selected MCP sources, and confirmed history for the selected person.

Product account authentication protects the new routes in this document. The existing `/api/voice`, `/api/voice/live`, and Telegram routes retain their previous access rules and protocol.

The development base URL is `http://localhost:8000`. JSON requests use `Content-Type: application/json`. Use HTTPS in production. Responses are JSON. NestJS errors include `statusCode`, `message`, and a machine-readable `code` in some cases. HTTP responses include the server's `X-Request-ID`. Dates and times use ISO 8601 in UTC. All-day calendar events use `YYYY-MM-DD` strings.

## Workspace account

### Sign in from Telegram Mini App

The primary frontend is the Telegram Mini App. On the first sign-in, the backend creates a user from the verified Telegram ID. Subsequent sign-ins return the same user.

`POST /api/auth/telegram` (200):

```json
{ "init_data": "<complete Telegram.WebApp.initData string>" }
```

Send the complete `Telegram.WebApp.initData` value. The backend does not accept `initDataUnsafe`, `user_id`, or a separate user JSON object instead. It validates the HMAC with `TELEGRAM_BOT_TOKEN`, the signature, and an `auth_date` no more than five minutes old before reading the user. If the data is stale, reopen the Mini App. [Validate initData](https://core.telegram.org/bots/webapps#validating-data-received-via-the-mini-app)

Sign-in response. For Telegram, the email can be `null`.

```json
{
  "access_token": "usr_<random-secret>",
  "token_type": "Bearer",
  "expires_at": "2026-12-24T12:00:00.000Z",
  "user": {
    "id": "<uuid>",
    "email": "user@example.com",
    "name": "Andrey",
    "identities": [{ "provider": "telegram", "subject": "123456789", "email": null }],
    "preferences": {
      "language": "ru",
      "hint_frequency": "rare",
      "hint_types": ["fact_check", "question", "goal", "tactic", "progress"],
      "retain_transcript": true
    }
  }
}
```

The client stores the token in secure storage and sends `Authorization: Bearer usr_...`. The session lasts 30 days. After it expires, sign in again through Telegram or Google. The database stores a SHA-256 hash of the token. Provider sign-in replaces password registration and login routes. Mini App sign-in does not grant MTProto access to chats. Linking a Telegram account from the earlier contract is a separate integration.

### Google sign-in and account linking

1. Open the separately deployed web client in a regular browser and call `POST /api/auth/google/start` without a token. The backend returns `authorization_url`, `flow_id`, `poll_token`, `expires_at`, and `poll_interval_ms: 3000` and sets an HttpOnly browser cookie. The flow lasts 10 minutes.
2. Open `authorization_url` in the same browser, for example in a separate tab. Keep `poll_token` only in the client that started sign-in and out of URLs.
3. Google redirects the browser to `GET /api/auth/google/callback`. The backend validates state, exchanges the code using PKCE, and validates the Google ID token and nonce. The page reports that sign-in completed. The application token stays out of the URL.
4. The original client polls `POST /api/auth/google/result` with `{ "poll_token": "gpl_..." }`. While the flow is incomplete, the response is `{ "status": "pending" }`. On completion, it is `{ "status": "authorized", "access_token": "usr_...", "token_type": "Bearer", "expires_at": "...", "user": { ... } }`.
5. The result is delivered once. A subsequent request returns `{ "status": "delivered" }`. If the result was lost, start sign-in again. An OAuth error returns `{ "status": "error", "message": "..." }`.

**Start, callback, and result use the same HttpOnly cookie with `SameSite=Lax`.** Host the HTTPS client and API on the same site, for example `app.example.com` and `api.example.com`. For different origins on the same site, set `credentials: "include"` and allow the client origin in `CORS_ORIGINS`. If the client and API are on different sites, the browser excludes the cookie from background requests even with `credentials: "include"`. In that case, proxy `/api` through the client origin and register the Google callback on that origin. The Mini App and an external browser may have separate cookie stores, so starting the flow in Telegram and forwarding only the Google URL will fail. The Google flow starts and finishes in the web workspace. The instructions below show how to sign in to the same account from the Mini App.

Google sign-in identifies users by the verified Google `sub`. Matching email addresses do not automatically merge users. To use Google to sign in to an existing Telegram account, call **`POST /api/auth/google/link` with the current `usr_` token** and complete the same flow. Poll the linking result with the same user session that started the flow.

To link in the other direction from a Google account, call `POST /api/auth/telegram/link` with the current `usr_` token and `{ "init_data": "..." }`. The response is the standard authentication envelope. If the provider is already linked to another user, the response is 409. Meeting data is not moved or merged automatically. `GET /api/me` returns the list of `identities`.

### Connect Google Calendar

Google sign-in and permission to access Calendar are separate actions. A Telegram user can connect Google to the same account, and a Google user approves the additional Calendar scopes.

- `POST /api/integrations/google-calendar/connect` with a `usr_` token starts the OAuth flow with `openid email profile`, `https://www.googleapis.com/auth/calendar.events.readonly`, and offline access. The response and callback match Google sign-in.
- `POST /api/auth/google/result` with the poll token and **the same user session** that started the connection returns `{ "status": "connected", "google_calendar": { "connected": true, "email": "...", "scopes": ["..."], "connected_at": "..." } }`.
- `GET /api/integrations/google-calendar/status` with a `usr_` token returns the connection status and stored permissions.
- `DELETE /api/integrations/google-calendar` with a `usr_` token deletes the stored backend credentials. Google remains linked as a sign-in method. To revoke all permissions, remove the application's access from the Google account.

The frontend receives only connection status. The backend encrypts the refresh token with `GOOGLE_TOKEN_ENCRYPTION_KEY` and obtains the Calendar request's access token in memory. Connecting Calendar ordinarily requests read access. Explicitly publishing events uses a separate authorization with permission to write to the user's calendar. [Google OAuth server flow](https://developers.google.com/identity/protocols/oauth2/web-server)

### Read calendar events

`GET /api/integrations/google-calendar/events` with a `usr_` token reads the current user's primary calendar. Optional `time_min` and `time_max` values are RFC 3339 timestamps with a time zone. The default range starts now and spans seven days, with a maximum of 90 days. `time_zone` is an IANA name such as `Europe/Moscow`. `limit` ranges from 1 to 100 and defaults to 30.

The 200 response includes `status`, `events`, `next_page_token`, `time_min`, `time_max`, and `time_zone`. `status` is `ready`, `not_connected`, `reauthorization_required`, or `unavailable`. For `reauthorization_required`, repeat the Calendar OAuth connection and then retry the original request. For the next page, send `page_token=next_page_token` and retain both time bounds from the first response and the original `time_zone` and `limit`.

Each event includes `id`, `title`, `start`, `end`, `all_day`, `time_zone`, `status`, `updated_at`, `organizer_email`, and `attendee_emails`. `title`, `time_zone`, `updated_at`, and `organizer_email` may be `null`. Timed events use UTC, and all-day events use `YYYY-MM-DD` dates with an exclusive `end` date. Each request reads current data, expands recurring events, and skips canceled ones.

### Switch from Telegram to an external browser for Google

1. From the authenticated Mini App, call `POST /api/auth/browser-handoff` with a `usr_` token. The response is 201 with `{ "code": "ABCD-EFGH-JKLM", "expires_at": "..." }`.
2. Show the user the sign-in code and open the **separately deployed client URL without secrets** in an external browser. The user enters the code in the workspace. The code grants account access. Keep it out of public posts, messages, URLs, and analytics.
3. The browser calls `POST /api/auth/browser-handoff/claim` with `{ "code": "ABCD-EFGH-JKLM" }` and no bearer token. The 200 response is the standard authentication envelope with a new `usr_` token for the same user.
4. In that browser, use the new session to call `POST /api/integrations/google-calendar/connect` or start Google linking. Finish callback and result with the same session and browser cookie.
5. On return to Telegram, the original session remains active. The Mini App refreshes `GET /api/integrations/google-calendar/status` and sees Calendar connected to the same user.

The single-use code lasts two minutes, is stored as a SHA-256 hash, and is tied to the original active session. An invalid, expired, or used code returns 401. If the result was lost, issue a new code. Creation is limited to five per minute per user and claiming to five per minute per IP. Glasses cannot create these codes. Logging out of the Mini App before using the code invalidates it. An existing browser session has its own logout.

- `GET /api/me` returns the current user with preferences, with status 200.
- `POST /api/auth/logout` revokes the current session and returns 200 `{ "status": "logged_out" }`. Other sign-ins remain active.
- `PATCH /api/me/preferences` partially updates preferences and returns the full preferences object with status 200.

```json
{ "language": "en", "hint_frequency": "on_demand", "retain_transcript": true, "time_zone": "Europe/Moscow" }
```

Allowed preferences are `ru|en` for `language`, `rare|normal|on_demand` for `hint_frequency`, an array of the example categories for `hint_types`, and a boolean for `retain_transcript`. Meetings inherit account preferences on creation and can then be changed separately. See the [retention policy](#retention-policy) for how `retain_transcript` applies.

`assistant_language` accepts `ru` or `en` and sets the language for new briefings, hints, reports, and email drafts. `null` falls back to the profile's `language`. Speech recognition uses the meeting's language. An existing briefing can be regenerated in the selected language.

Telegram sign-in is limited to 30 requests per minute per IP and Telegram linking to 10 per minute per account. Google endpoints also enforce rate limits. Exceeding a limit returns 429. These limits apply within one process. Authentication and Google flows require the corresponding provider credentials. Other product endpoints work with an issued `usr_` token.

## Pair glasses

1. The glasses app calls `POST /api/devices/pairing-codes` without a bearer token. The optional body field is shown in `{ "name": "My glasses" }`.
2. The 201 response contains `pairing_id`, an eight-digit `code`, `poll_token`, `expires_at`, and `poll_interval_ms: 3000`. Keep the secret `poll_token` on the device. The lens displays only the `code`. Pairing expires after five minutes.
3. In the workspace, the user calls `POST /api/devices/pair` with a user bearer token and `{ "code": "12345678" }`. A 201 response of `{ "status": "paired", "device_id": "<uuid>" }` confirms that the owner approved the single-use code.
4. Every three seconds, the glasses call `POST /api/devices/pairing-status` with `{ "poll_token": "pair_..." }` and no user token. Until the code is confirmed, the response is `{ "status": "pending" }`.
5. After confirmation, the glasses receive `{ "status": "paired", "device_token": "dev_...", "device": { "id": "<uuid>", "name": "My glasses", "expires_at": "...", "created_at": "...", "last_seen_at": "..." } }` **once**.
6. Store the device token and send it as `Authorization: Bearer dev_...`. It lasts 30 days. Polling again after delivery returns `{ "status": "delivered" }`.

If the token response is lost, pair again and remove the inaccessible device in the workspace. The database cannot return the token again. An expired code or secret returns 404, and a used code returns 409. Keep the pairing secret and device token out of URLs.

`GET /api/devices` with a user token returns active devices. `DELETE /api/devices/:deviceId` revokes a device and returns `{ "status": "revoked" }`. Its token becomes invalid. Another user's device returns 404.

You can revoke confirmed pairing immediately using `device_id` from the `pair` response, even before the glasses obtain their token. After revocation, pairing-status returns 404. The GET list includes only activated devices.

Glasses can **only use GET to list meetings and retrieve a meeting**. Registration, preferences, people, meeting creation and updates, and device management require a `usr_` token. Meeting reads verify ownership against the device's owner.

Code creation is limited to five requests per minute per IP, confirmation to 10 per IP and account, and polling to 30 per IP. An account can have up to five unexpired active devices and confirmed pairings in total. Exceeding this limit at confirmation or token issuance returns 409 with `code: device_limit_reached`. Authorized device activity updates `last_seen_at` at most once per minute.

## People

All routes require user authentication and return only the user's own data.

| Route | Body or parameters | Response |
| --- | --- | --- |
| `POST /api/people` | `{ "name": "Alex", "notes": "Contract counterparty" }` | 201 with the person object. |
| `GET /api/people?q=alex` | Optional name search. Up to 200 records. | 200 with an array. |
| `GET /api/people/:id` | UUID. | 200 with the contact profile, including `recent_reports`, `open_commitments`, and `agreements`. Agreements combine saved decisions for the contact with confirmed mutual decisions from messages. `who` contains the owner of the action or `null`. Original Telegram turns are available in `telegram_agreements`. |
| `PATCH /api/people/:id` | `name`, `notes`, or both. | 200 with the updated object. |
| `DELETE /api/people/:id` | UUID. | 200, `{ "deleted": true }`. |
| `GET /api/people/:id/commitments` | `status=open\|done\|cancelled\|closed\|all`, default `open`. `limit` from 1 to 100, default 50. `offset` from 0 to 10,000. | 200 with an array. |
| `PATCH /api/commitments/:id` | For report commitments, any combination of `who`, `due_date`, and `status`. For Telegram commitments, `status`. | 200 with the updated commitment. |

The basic contact fields are `id`, `name`, `notes`, `created_at`, and `updated_at`. `name` is limited to 200 characters, and `notes` to 10,000. `recent_reports` includes up to 20 of the latest confirmed reports with `meeting_id`, `report_id`, `title`, `summary`, and `confirmed_at`. `open_commitments` contains the first 50 open commitments. The meeting API provides the full report.

A commitment contains `id`, `person_id`, `meeting_id`, `report_id`, `who`, `what`, `due_date`, `status`, `event_ids`, `created_at`, and `updated_at`. `event_ids` references turns from the report. The responsible person and due date may be `null`. A nonempty due date uses `YYYY-MM-DD`. Status is `open`, `done`, or `cancelled`. Another account's contact or commitment returns 404.

Confirming a report creates commitments for the selected contact. Confirming again preserves IDs and manual edits for rows whose action, owner, and due date still match the report. If you replace or remove a row and confirm the new revision, the list updates. Until the new revision is confirmed, the report and its commitments are hidden from the contact profile. Deleting the contact removes its commitments and unlinks its meetings. Deleting a meeting removes its report and associated commitments.

### Telegram agreements and commitments

After syncing a selected private chat, the server analyzes new verified text turns with their preceding context. An agreement requires messages from both parties about the same terms. A commitment requires an explicit promise from the responsible person. Later messages can clarify a due date, cancel an item, or close it. An ambiguous deadline stays in the text. The server returns a `due_date` when it can infer it from the conversation.

`agreements` includes titles of saved decisions and active agreements from the chat. `telegram_agreements` contains `id`, `text`, `chat_id`, and `evidence`. A chat commitment has `source: "telegram"`, `chat_id`, and `evidence`, with `meeting_id` and `report_id` set to `null`. Evidence includes `message_id`, `actor` (`owner` or `contact`), `sent_at`, and `quote`. An open contact profile checks agreements, commitments, and materials every 30 seconds. Reprocessing older messages preserves a manually set status. A later turn that explicitly changes the status updates it.

On first run, the server starts with up to 30 days of available history, subject to the chat's initial cutoff. Open tasks remain after that period. Editing or deleting the source message triggers reanalysis of the affected history. Revoking chat access removes its records from the contact profile. The worker uses `TELEGRAM_PORTRAIT_MODEL` and the `TELEGRAM_PORTRAIT_POLL_MS` interval. Set `TELEGRAM_CHAT_ACTIONS_ENABLED` to control this processing separately. The default follows `TELEGRAM_PORTRAIT_ENABLED`.

## Meetings

The `POST /api/meetings` body can include a `request_id` UUID. If the response is lost, repeating the request with the same ID returns the meeting created for the current user. Save changes after creation with PATCH.

`POST /api/meetings` with a user token

```json
{
  "title": "Long-term contract negotiation",
  "type": "negotiation",
  "person_id": "<person UUID or null>",
  "goals": ["Agree on the budget", "Confirm deadlines and responsibilities"],
  "user_role": "Customer representative",
  "instructions": "Suggest questions and remind me of my red lines",
  "scheduled_at": "2026-11-25T15:00:00+03:00",
  "language": "ru",
  "hint_frequency": "rare",
  "retain_transcript": true
}
```

`title` and `goals` are required. Provide one to three unique nonempty goal strings. `type` defaults to `negotiation`. Other options are `technical_debate`, `job_interview`, and `introduction`. `person_id` is a UUID for one of the user's contacts or null. `scheduled_at` is a datetime with an explicit time zone or null. `language`, `hint_frequency`, `hint_types`, and `retain_transcript` can be overridden per meeting.

The 201 response is the meeting object with the listed fields plus `id`, `status: "draft"`, `created_at`, and `updated_at`. `goals` returns an array of objects such as `{ id: "<uuid>", text: "Agree on the budget", status: "open" }`. Meetings currently have only the `draft` status. Starting a live meeting session does not change the product-level meeting status. RAG readiness reflects actual processing.

| Route | Access and behavior |
| --- | --- |
| `GET /api/meetings` | User or glasses. Lists up to 200 of the owner's meetings. |
| `GET /api/meetings?date=2026-11-25` | Filters by **UTC calendar day** regardless of the glasses' local time zone. |
| `GET /api/meetings/:id` | User or glasses. Returns the owner's meeting detail. |
| `PATCH /api/meetings/:id` | User. Partially updates creation fields. |
| `PATCH /api/meetings/:id/goals/:goalId` | User. `{ "status": "open" }`, `in_progress`, or `achieved`. |
| `DELETE /api/meetings/:id` | User. Returns 200 `{ "deleted": true }`. Close all open live sessions first. Data from closed sessions is removed with the meeting. |

When replacing the goals array, existing goals with the same text keep their UUID and status. New goals receive a UUID and `open`. Use the separate goal endpoint to change only its status. Another account's meeting, contact, or goal returns 404. Invalid values return 400. Missing or invalid tokens and device tokens on management routes return 401.

### Drafting the next meeting

`POST /api/meetings/:meetingId/next-meeting-draft` with a `usr_` token returns 200 without writing anything. An empty body `{}` gathers suggested goals from open commitments and unfinished goals. To prepare with calendar context, pass `calendar: {}` or an object with event list parameters. To prefill the title and time, repeat the request with the same calendar object and the `calendar_event_id` from the chosen page. If Calendar is disconnected or unavailable, the client still receives a draft based on history. For an all-day event, `draft.scheduled_at` remains `null`.

The response contains `draft` in the same format as the `POST /api/meetings` body, `history.reports` with the five most recent confirmed reports, `history.open_commitments` with 10 open commitments, and `calendar` with a status and matching dates or `null`. Calendar events in this response include `id`, `title`, `start`, `end`, `all_day`, and `time_zone`. Show the prefilled fields to the user. After confirmation, send `draft` with the user's edits to `POST /api/meetings`. Calendar data and the previous meeting's retention settings are not copied automatically.

## Live meeting sessions in the current development stage

This is a separate stream attached to a meeting. Use the meeting WebSocket rather than the general `/api/assistant/live` endpoint. Its path includes `meetingId`, and the backend verifies that the token owner owns both the session and meeting. It accepts `usr_` user tokens and `dev_` tokens from paired glasses. Send the token in the first JSON message and keep it out of the URL.

### Creating a live session

```http
POST /api/meetings/:meetingId/live-sessions
Authorization: Bearer <usr_... or dev_...>
```

No request body is needed. The server returns `201`.

```json
{
  "session_id": "<uuid>",
  "meeting_id": "<uuid>",
  "status": "open",
  "expires_at": "2026-12-01T12:00:00.000Z",
  "reused": false
}
```

Create the session after the user selects a meeting and presses Start. Starting again after a live session closes creates a new session, until the meeting is explicitly ended. After `POST /end`, new live sessions are rejected with 409. A deleted meeting or a meeting belonging to another user returns 404. A device token can start a session only for a meeting belonging to the device owner.

### Connecting and resuming

Connect to `wss://<host>/api/meetings/:meetingId/live` (`ws://localhost:8000/api/meetings/:meetingId/live` locally). Send this message first.

```json
{
  "type": "session.start",
  "access_token": "usr_... or dev_...",
  "session_id": "<uuid>",
  "after_event_id": 0
}
```

`session_id` must belong to the same `meetingId`. `after_event_id` is the last event the client applied and saved. When reconnecting to the same session, send it to replay missed events without displaying duplicates. On success, the server sends `session.ready`, replays the saved feed after the cursor, then sends `session.resumed` with `last_event_id`. Deduplicate events with `event_id`. After reconnecting, keep using the same session instead of creating another while the meeting remains open.

The meeting WebSocket uses the transport and idempotency rules from the [packet protocol](assistant-packets-api.md). Send `input_audio_buffer.append` followed by `input_audio_buffer.commit`, or send one `input.audio`. For text input, use `input.text`. Reuse `request_id` only with identical contents. The backend assembles the frames, calls the OpenRouter STT model configured in `OPENROUTER_STT_MODEL`, and sends the recognized text to the OpenRouter text model. Partial transcription is not available while frames are arriving.

To generate the response, the backend uses the meeting title and type, goals and statuses, user role, instructions, language, and hint settings. Clients do not resend these fields in `session.start` and cannot override them through a prompt. `session.ready` contains the session fields and a unique `connection_id` for this connection. Each account can have at most 20 simultaneously unclosed sessions. Exceeding the limit returns `live_session_limit_reached`. The backend uses a window of recent turns and short excerpts from earlier ones. Searching meeting materials and a person's history has a 1.5-second budget and returns up to three fragments of each type. In parallel, the server searches the meeting's selected MCP sources for the topic of the current turn. All MCP query refinements share a budget of up to eight seconds. The model can use up to three retrieved fragments for the same hint. When GBrain is unavailable, processing continues with the available data.

After recognizing an accepted utterance, the server saves a `transcript.final` event with `event_id`, `request_id`, `transcript`, and `speaker`. It arrives before the generated hint and is replayed when the session resumes. Use `request_id` as the key when displaying the recognized utterance so a subsequent `response.transcript` updates the same turn. Text input retains its existing behavior and is returned in `response`.

The client starts and stops the microphone. `audio.accepted` acknowledges a saved frame, and `request.accepted` confirms that a complete utterance is queued. `session.status` and `session.closed` reflect session shutdown. A meeting `request.error` has `stage: "stt"` for recognition failures or `stage: "llm"` for generation failures. If generation fails, any transcript already obtained remains in the feed. Retrying after a terminal error requires a new `request_id`.

The meeting `response` event includes the existing fields and a structured hint.

```json
{
  "type": "response",
  "event_id": 18,
  "request_id": "turn_002",
  "transcript": "The delivery lead time will be thirty days.",
  "speaker": "other",
  "text": "Ask why the lead time is 30 days.",
  "hint_status": "shown",
  "hint": {
    "type": "goal",
    "mode": "automatic",
    "at": "2026-11-25T10:30:00.000Z",
    "text": "Ask why the lead time is 30 days.",
    "goal_id": "<uuid>",
    "evidence": null,
    "sources": []
  }
}
```

`hint.type` accepts `fact_check`, `question`, `goal`, `tactic`, or `progress`. The backend applies the meeting's `hint_types` list. `goal_id` can be `null` or the ID of a goal from the current meeting. For `fact_check`, `evidence` is `cited` when material is referenced or `unconfirmed` when no supporting fragment is available. Other types receive `null`. `sources` contains the fragments sent to the model, including `material_id`, `ordinal`, `excerpt`, text offsets, and a URL when available. References to meeting history have `kind: person_memory`, `memory_kind: report | commitment`, `person_id`, `meeting_id`, `report_id`, `commitment_id`, and `source_id`. Saved references to history omit the original excerpt. A `progress` hint does not change a goal's status by itself.

On the glasses, display only `hint.text`, which is also available as `response.text`. GBrain references for the workspace appear in `hint.sources` with `kind: mcp`, the connection identifier, and available metadata. The original GBrain excerpt is used for generation and omitted from the event.

For audio, automatic hints are sent at least 15 seconds apart in `normal` mode or 45 seconds apart in `rare` mode. In `on_demand` mode, `input.text` and `next_hint` still work as manual requests. A manual request bypasses the interval but respects the allowed categories. The server filters matches with the last ten hints after normalizing whitespace, punctuation, and case.

If there is no hint, `response` still completes the request. It has `text: ""`, `hint: null`, and a `hint_status` of `disabled`, `on_demand`, `cooldown`, `duplicate`, or `no_hint`. Update the transcript without displaying an empty hint. A provider error or invalid model response produces `request.error` with `stage: "llm"`.

### Speaker calibration

`GET /api/me/speaker-profile/reading-prompt` returns the reading prompt and recording limits. The user can stop recording early, with a minimum duration of one second. To use the sample in future meetings, upload it through `POST /api/me/speaker-profile`.

After `session.resumed`, ask the wearer to record up to 60 seconds of their own speech with the same microphone used for the meeting. The sample must contain clear speech from one person. Send `{ "type": "speaker.calibrate", "request_id": "cal_1", "audio": "<base64 PCM16 LE mono>", "sample_rate": 16000 }` over the meeting WebSocket or call `POST /api/meetings/:meetingId/live-sessions/:sessionId/speaker-calibration` with the same body without `type`. Both 16 and 24 kHz are supported, up to five requests per minute per account. The response `{ "type": "speaker.calibrated", "request_id": "cal_1" }` confirms that the reference was saved. On a `speaker_calibration_invalid` WebSocket error, record another sample. `speaker_calibration_unavailable` (HTTP 503) means the local encoder is temporarily unavailable or busy, so calibration can be retried.

When running without Docker, provision the local model with `node scripts/provision-speaker-model.js`. The script verifies SHA-256 and reads `SPEAKER_EMBEDDING_MODEL_PATH` from the environment or `.env`. The Docker image already bundles the model.

A local model extracts a voice embedding from the sample. The server keeps the embedding and its version identifier until the live session closes or expires. The reference remains available when reconnecting to the same session. Previously saved loudness profiles and profiles from incompatible versions require recalibration. The backend uses the raw sample only to compute the reference. The reference also remains on the backend.

### Persistent voice profiles

In People, attach a sample to the selected contact profile. The account settings let the owner add their own sample. Within a meeting, its calibration takes priority over the owner's persistent profile.

| Method | Path | Result |
| --- | --- | --- |
| GET, POST, DELETE | `/api/me/speaker-profile` | Check whether the owner's profile exists, save it, or delete it |
| GET, POST, DELETE | `/api/people/:id/speaker-profile` | The same actions for a contact profile owned by the user |
| GET | `/api/telegram/voice-samples` | Selected chats from the linked personal Telegram account |
| GET | `/api/telegram/voice-samples?chat_id=…` | Voice messages from the chat with ID, timestamp, duration, and forwarding flag |
| POST | `/api/telegram/voice-samples/import` | Import a selected voice message by `chat_id`, numeric `message_id`, and optional `person_id`. Without `person_id`, the sample is assigned to the owner. |

In an authorized private chat, a background job checks up to ten distinct incoming voice messages from the contact. An automatic profile requires at least five mutually similar samples and a clear majority. If there is too little data, the job retries later. An already saved profile takes priority.

Managing profiles requires a user Bearer token. Telegram voice messages also require the `X-Telegram-Session` header with the MTProto session token for the same Telegram user. For a forwarded message, choose the profile for the person actually speaking. For manual upload, send a multipart `file` field with one WAV, MP3, OGG, or WebM file up to 10 MiB and 60 seconds. Use a clip with one person speaking. Profile management returns `{"has_profile":true}` or `{"has_profile":false}`. The server decodes the sample locally with ffmpeg, stores the vector for the current model version, and releases the original audio.

To select older chats, start with `GET /api/telegram/dialogs?cursor=start` and an MTProto Bearer token. Pass the returned `next_cursor` as `cursor` in the next request. For voice messages, add `paged=1` to the selected chat request. Pass `next_before` as `before` to read earlier messages. If the server is still looking up a previously authorized chat, pass the returned `lookup_cursor` as `dialog_cursor` to continue searching. Each page can contain up to 50 entries.

### Turns from multiple participants

The microphone client sends speech over WebSocket with `input_audio_buffer.append` and `input_audio_buffer.commit`. The client chooses packet boundaries, for example by detecting a pause. The backend compares audio with the profiles of the owner and invited participants, including additional participants. For distinguishable unknown voices, it assigns a temporary label that remains stable within the session. Short, overlapping, or low-confidence segments may be marked `unknown`.

Audio `transcript.final` and `response` events have a `segments` array. Each item includes `start_ms` and `end_ms` relative to the current packet, `transcript`, `speaker`, and, when identifiable, `person_id` with `person_name` or `guest_tag`. The general `transcript` contains the entire packet's text. The top-level `speaker` is `unknown` for a packet with multiple segments. If segmented transcription is unavailable, the server tries to recognize the packet as a whole. Voice vectors stay on the server.

`GET /api/meetings/:meetingId/live-sessions` lists the available meeting sessions. Read each session's history through `GET .../live-sessions/:sessionId/events?after=N` in pages of up to 200 events. Before report confirmation, the user can correct a speaker through `PATCH .../live-sessions/:sessionId/speaker-labels`. Send the `event_id` of the `transcript.final` event, a zero-based `segment_index`, and the meeting participant's `person_id`. If the guest number is known, `{"guest_tag":2,"person_id":"<participant UUID>"}` is enough. To correct the exact label the user saw, include `expected_person_id` with the previous ID or `null` for an unlabeled guest. A mismatch returns 409. For a new guest, send `{"guest_tag":2,"new_person_name":"Ilya"}`. The server creates a profile and adds Ilya to the meeting. Repeating the request with the same name and guest number returns the same profile. For a guest already associated with someone else, provide the correct `person_id`. The guest label updates in related turns in the same session. If the person has no sample for this model, an available vector from the labeled turn can be used. Subscribers receive `speaker.labeled`. Updating a label during report generation returns 409.

After successful report generation with transcript retention off, turn text, segments, and temporary voice vectors are removed. With retention on, a completed report keeps turn text and speaker labels after the live session expires seven days after creation. The owner can access this history from the report's sessions section. Turn vectors are removed when the report is confirmed or the session is removed. Reports and persistent voice profiles are stored separately from the session.

### Gesture and button actions

```json
{ "type": "meeting.action", "action": "next_hint" }
{ "type": "meeting.action", "action": "dismiss_hint", "target_event_id": 18 }
{ "type": "meeting.action", "action": "mark_moment", "target_event_id": 17 }
{ "type": "meeting.action", "action": "set_goal_status", "goal_id": "<uuid>", "status": "in_progress", "target_event_id": 17 }
```

`next_hint` creates a manual hint request. The result arrives as a saved `response`. For `dismiss_hint`, provide the `event_id` of the response with the displayed hint.

For bookmarking and manual status updates, provide the `event_id` of a `transcript.final` or `response` with a turn in the same session. Allowed goal statuses are `open`, `in_progress`, and `achieved`. The first command saves `meeting.action_result` with `status: "recorded"`, `action`, `target_event_id`, and `event_id`. Manual update results also include `goal_id`, `goal_status`, and `origin: "manual"`. They appear in history after reconnecting and in the GET response for the meeting. Model hints do not update goal status.

Repeating a bookmark for the same turn or the same goal update returns an unsaved `meeting.action_ack` with `status: "duplicate"` and `result_event_id`. `transcript.final` and `response` with the same `request_id` count as one turn. To update a goal without referencing a turn, use HTTP `PATCH /api/meetings/:id/goals/:goalId` with `status`.

### Closing a live session

```json
{ "type": "session.close" }
```

The backend stops accepting new requests, processes accepted requests, and saves `session.closed`. Losing the WebSocket does not end the meeting. The client can resume the same session with its `session_id` and cursor. Live delivery assumes one backend instance. Multiple instances require shared notification delivery and job leases. To end the meeting and start its report, call `POST /api/meetings/:meetingId/end`. A live session can be closed without creating a report.

### Retention policy

Sessions and their feeds remain available for up to seven days after creation. `retain_transcript` is inherited from account preferences and can be overridden when creating or editing a meeting that is still open. The current default of `true` reflects the transcript retention decision in the design document. With `false`, the full transcript is temporarily available for the live session and report generation. A single transaction saves the completed report and clears the transcripts. The cleared events retain their `event_id` and metadata in the HTTP feed and WebSocket replay, add `redacted: true`, and omit `transcript`. A client receiving a completed report with retention off should clear locally saved copies of the transcript. Bookmarked moments and quotes selected for the report remain as report data. With retention on, the server keeps turn text for reports that are queued or still within the active processing window. After session expiration, cleanup removes a failed report's meeting transcript, including any previously archived copy.

Frames are removed after commit, clear, meeting end, or 15 minutes without new frames. A temporary packet in a live meeting session is cleared immediately after recognition or on a terminal error. In a general session it is cleared when the response is ready or on a terminal error. Audio is not archived in application files.

## Meeting preparation

### Account connections

All integration requests use the current user's Bearer token. After linking a personal Telegram session, the client can manage it through the same app account from another device.

| Operation | Contract |
| --- | --- |
| Calendar status | `GET /api/integrations/google-calendar/status` returns `login_configured`, `configured`, `connected`, `live_enabled`, `sync_status`, `last_synced_at`, and the connected calendar's email address. |
| Enable or disable automatic import | `PUT /api/integrations/google-calendar/live` with `{"enabled":true}` or `{"enabled":false}`. Background import from the primary calendar uses a 90-day window. |
| Schedule changes | A meeting returns `calendar_sync_issue` as `null`, `cancelled`, or `schedule_conflict`, and `calendar_scheduled_at` with the last known event time. |
| Personal Telegram | `GET /api/integrations/telegram` returns `status`, `name`, and `can_disconnect`. `DELETE` on the same path disconnects the session. |
| Connect Telegram | Call `POST /api/integrations/telegram/send-code` with `phone`, then `POST /api/integrations/telegram/verify` with `challenge_id` and `code`. On `password_required`, retry verify with `challenge_id` and `password`. |
| Chat access | Start with `GET /api/integrations/telegram/dialogs?cursor=start`, then use `next_cursor`. `GET /api/integrations/telegram/selected-chats` returns the saved selection. For `PUT`, send the `chat_ids` and `expected_chat_ids` arrays. |
| GBrain sources | `GET /api/integrations/mcp/connections` returns `configured` and a `connections` list. |

### Meeting and participant selection

The client can request a calendar event or a suggestion from a private Telegram chat through the API. Nothing appears in the meeting list until the suggestion is accepted. Confirmation creates an editable draft with the generic goal “Agree on next steps.” For a suggestion with a recognized time, the client can confirm it in `confirmed_scheduled_at`. For an all-day event, the user specifies the exact time. Repeating confirmation returns the same meeting.

| Action | User API |
| --- | --- |
| Load suggestions | `GET /api/meeting-suggestions` → `{suggestions:[{id,title,contact_name,person_id,created_at,proposed_scheduled_at}]}` |
| Receive suggestion updates | `GET /api/meeting-suggestions/stream` with a user Bearer token returns an SSE stream. The `suggestions` event contains the complete list in the same format as the regular GET. The current snapshot arrives on every connection and after a list change. A change wakes the open stream after it commits in PostgreSQL. `MEETING_SUGGESTIONS_POLL_MS` sets the fallback polling interval, 30 seconds by default. |
| Confirm a meeting and start preparation | `POST /api/meeting-suggestions/:id/prepare` with optional `person_id` and the `X-Telegram-Session` header to import an authorized chat. The 202 response contains `meeting_id`, `briefing_id`, `status`, and `history_status`. |
| Accept or dismiss | `POST /api/meeting-suggestions/:id/accept` with optional `person_id` → `{meeting_id}`. `POST .../:id/dismiss` → `{status:"dismissed"}`. |
| Select an event from the primary calendar | `POST /api/integrations/google/calendar/select` with `event_id` and optional `participants:[{email,person_id}]` → `{meeting_id}`. |
| Prepare a meeting from Calendar | `POST /api/integrations/google/calendar/prepare` with `event_id`, optional `participants` and `drive_files`, and the `X-Telegram-Session` header → 202, `{meeting_id, briefing_id, status, history_status}`. The briefing is available from `GET /api/meetings/:id/briefing`. |
| Apply a schedule change from Calendar | The same `POST /api/integrations/google/calendar/select` with `event_id` and `refresh_schedule`, for example `{"event_id":"abc123","refresh_schedule":{"expected_scheduled_at":"2027-01-09T13:30:00+03:00"}}` → `{meeting_id}`. |
| Get Telegram contacts | `GET /api/telegram/contacts` → `{contacts:[{id,name,person_id?}]}`. |
| Confirm a Telegram contact on a profile | `PUT /api/people/:id/telegram-contact` with `{"contact_id":"123"}`. `DELETE` removes the association. |
| Import chat history | `POST /api/meetings/:id/telegram-history` with selected participant `person_ids` → `{imported}`. |
| Add a document | `GET /api/integrations/google/drive/config` returns public Picker settings. `POST /api/meetings/:id/google-drive` with `file_id`, optional `resource_key`, and temporary `access_token` → `{material_id}`. |
| Publish to the primary calendar | `POST /api/integrations/google-calendar/connect-write` begins a separate OAuth flow. `POST /api/meetings/:id/google-calendar` with `{"duration_minutes":30,"confirmed":true}` → `{event_id}`. |

**Automatic preparation before a meeting.** The server polls the linked Google account's primary calendar and the queue of accepted Telegram suggestions. By default, the preparation window is 30 minutes and the account is polled every 60 seconds. The window includes confirmed events at a specific time and scheduled local drafts. Accepting a Telegram suggestion queues it immediately, even without a scheduled time. For a suggestion from a private chat, the server checks the original permission. Calendar preparation uses the linked profile's latest active session and its selected chats. If some sources are unavailable, the briefing can use the remaining sources. The server makes the result available through the regular `GET /api/meetings/:id/briefing`. To use it in Live, open the corresponding meeting and start recording.

For new meetings, choose up to ten connected GBrain or MCP sources in advance through `PATCH /api/me/preferences` with `default_meeting_source_ids` (an array of UUIDs). An empty array clears the selection for future meetings. Sources for an existing meeting can be changed in its settings. Drive uses documents that the user attaches to that meeting. Configure the server in `.env` with `AUTO_PREPARATION_ENABLED`, `AUTO_PREPARATION_LOOKAHEAD_MINUTES`, and `AUTO_PREPARATION_SCAN_SECONDS`.

**Meeting time from Telegram.** The account's `time_zone` setting accepts an IANA time zone such as `Europe/Moscow`. Pass `null` to clear it. The server interprets “tomorrow” based on when the original message was sent in that time zone. For an explicit interval such as “let's call in 15 minutes,” the model returns the duration and the message ID holding the proposal. The server measures the interval from that message's send time, even if the profile has no time zone. For a calendar date and time, a missing time zone, ambiguous time, or an hour skipped or repeated during daylight saving changes yields `proposed_scheduled_at: null`. A resolved time arrives in ISO 8601 in UTC.

To save the displayed time, send it as `confirmed_scheduled_at` in `POST .../:id/accept` or `POST .../:id/prepare`. For example, for a displayed value of `2026-11-27T12:00:00.000Z`, use `{"confirmed_scheduled_at":"2026-11-27T15:00:00+03:00"}`. On first acceptance, an empty body or `null` in this field creates an unscheduled draft. A stale confirmation returns 409. Repeating acceptance keeps the existing draft, including any manual changes to its schedule.

**Preparation from Google Calendar.** The server rereads the event from the primary calendar. Importing Telegram history requires a linked personal session and authorized participant chats. For an existing draft, an explicit `participants` list can narrow the selection to confirmed participants. The server returns 409 if the supplied associations conflict with contact profiles or with the draft's participants. Without the `X-Telegram-Session` header, the server uses existing materials for eligible participants. If some chats cannot be read in full, it returns `history_status: "partial"` and prepares a briefing from the available data. `drive_files` can contain up to five files selected through Picker. Each item includes `file_id`, temporary `access_token`, and `resource_key` if needed, as in the single-document import endpoint. If a selected file fails to download, retry with the same `event_id`. Already imported files remain attached to the same meeting. To change the schedule of an imported draft, use the event selection endpoint's separate `refresh_schedule` mode.

Preparing from a suggestion uses the meeting's attached materials. If the request has a linked personal session token and the original chat is authorized, the server synchronizes that chat first. `imported` means synchronization succeeded, even when chat history is empty. `not_connected` means no session was supplied, `not_selected` means no eligible participant association to an authorized chat exists, and `unavailable` means a temporary Telegram read error. With any of the latter three statuses, preparation can use existing materials. `TELEGRAM_SUGGESTION_HISTORY_TIMEOUT_MS` controls how long to wait for Telegram, with a default of 6000 ms. An invalid personal session token returns 401. A token from another Telegram profile returns 403 before the suggestion is accepted. The same suggestion ID can be retried. The result is available through `GET /api/meetings/:id/briefing`.

**Telegram Business.** Enable Business mode for the bot in BotFather and connect it to the intended private chats in Telegram Business. Use `setWebhook` to register the `business_connection`, `business_message`, `edited_business_message`, and `deleted_business_messages` update types for the public HTTPS endpoint `/api/telegram/business/webhook`. Set `secret_token` to `TELEGRAM_BUSINESS_WEBHOOK_SECRET`. If the bot already receives other update types, keep a single handler and its routing when configuring the webhook. The owner's registered Telegram ID must be linked to the workspace account. Editing or deleting the original message removes a stale suggestion. When accepting, the user can select an existing profile. If no profile is linked or selected, the server creates one using the contact's name. [Telegram Business](https://core.telegram.org/bots/api#businessconnection) · [Webhook setup](https://core.telegram.org/bots/api#setwebhook)

**Recognizing meeting arrangements.** The server defaults to `TELEGRAM_INVITATION_MODE=llm`. For new messages in an authorized chat, the model receives a limited dialogue window, message IDs, author and counterpart roles, send timestamps, and the profile time zone. The defaults are up to eight turns over 30 minutes and up to 600 characters per turn. In LLM mode, a voice message in an authorized chat can confirm, reschedule, or cancel a suggestion like a text message. For voice messages up to 30 seconds and 10 MiB, the app's configured speech recognition service (`AUDIO_BACKEND`) transcribes the audio. The result is added to the dialogue with the original author and timestamp. Audio is processed in memory. Regular messages from the same chat are classified too. For a contact linked to a profile, the personal Telegram archive is loaded separately for context. Older archived messages do not generate suggestions.

The model response includes `action` (`suggest`, `withdraw`, or `none`), the arrangement's starting identifier `anchorId`, `title`, supporting message IDs `evidenceIds`, and the local date and time in `localDate` and `localTime`. The server verifies references to turns and converts an unambiguous time to UTC using the user's time zone. Clarifying the time updates a pending suggestion. If no exact time can be determined, `proposed_scheduled_at` stays empty. The user accepts the suggestion to create a meeting. The client supplies the proposed time in `confirmed_scheduled_at` to save it.

Configure the model, dialogue depth, time window, and timeout in `.env` using `TELEGRAM_INVITATION_MODEL`, `TELEGRAM_INVITATION_CONTEXT_MESSAGES`, `TELEGRAM_INVITATION_CONTEXT_MINUTES`, and `TELEGRAM_INVITATION_TIMEOUT_MS`. Processing can be retried on provider errors. Enable the local-rules compatibility mode explicitly with `TELEGRAM_INVITATION_MODE=rules`. Restart the server after configuration changes. When updating, apply migrations with `npm run db:migrate`.

**Automatic enrollment for selected contacts.** After a private chat is selected, the server finds the contact by Telegram ID in the background, creates or reuses their profile, and checks five to ten distinct incoming voice messages from that contact. Previously linked private chats are also queued on server upgrade. Groups, self-chats, bots, and forwarded voice messages are excluded. If a recording is poor quality, the server checks earlier voice messages. If samples are still unavailable, it retries after `TELEGRAM_ENROLLMENT_RESCAN_MS`, one day by default. The profile stores a voice profile for the current model, and audio is processed in memory. An existing completed profile takes priority. Deselecting the chat stops its processing. The saved contact and profile remain available for future meetings. To check whether the profile is ready, read `has_profile` from `GET /api/people/:id/speaker-profile`.

### Contact profile from selected chats

After selecting a private chat and linking a contact profile, the server analyzes available history from the last 30 calendar days in UTC. If a shorter initial window was configured for that chat with `TELEGRAM_PORTRAIT_HISTORY_DAYS` (1–30), that lower bound remains in effect. The model receives original text with turn dates and authors. The owner's outgoing messages help establish context, while behavior examples come from the contact's own messages. While Telegram loads the archive or rechecks the authors of older messages, the profile reflects the portion already available.

For a selected chat, the server considers JPEG, PNG, and WebP images and PDF, DOCX, TXT, and MD documents up to 20 MiB per file. Extracted attachment content, up to 16,000 characters, is attached to the original message. Quotes include only the contact's words from the conversation.

In the `GET /api/people/:id` response, `telegram_portrait.summary` contains profile text with the sections “Behavior observations” and “Hypotheses.” Use `telegram_portrait.facts` to display individual findings with examples. `kind` can be `behavior` (an observation) or `hypothesis` (a possible explanation). Each item has `topic_key`, `text`, a supporting message reference (`chat_id`, `message_id`, `sent_at`), and an `evidence` array. Items in `evidence` include the same three reference fields and the contact's exact words in `quote`. For older clients, `about` contains the summary, `about_status` reports `ready`, `pending`, `insufficient`, or `unavailable`, and `sections` preserves old section keys while adding `behavior` and `hypotheses` arrays. When there are no findings, `summary` and `facts` are empty. Confirmed decisions remain on the contact profile in `agreements`. The owner's private notes are available separately in `notes`.

Extraction uses `OPENROUTER_API_KEY` and defaults to `openai/gpt-6-luna`. `TELEGRAM_PORTRAIT_MODEL` and `TELEGRAM_PORTRAIT_POLL_MS` set the model and queue polling interval. A month usually fits in a single request. When the context overflows, the server carries findings, supporting turns, and dialogue context at the boundary into the next part. `TELEGRAM_PORTRAIT_ENABLED=false` stops background analysis. When upgrading the server, apply migrations with `npm run db:migrate`. Profiles for selected chats are recalculated in the background. New turns and newly recognized attachments accumulate for up to six hours after the last calculation. If there are no findings yet, new data trigger recalculation after one minute. If an edit or deletion to a source turn is detected, the profile is hidden until it is recalculated.

Deselecting a chat closes access to its profile. In a completed briefing, `participant_portraits` includes the same `summary` and `facts` with `person_id` and `person_name`. Access from the briefing or Live requires meeting material tied to an active permission for that chat and participant.

**Personal Telegram.** A persistent connection through `/api/integrations/telegram` uses the owner's Bearer token. For the older connection method using a separate personal session, send its `X-Telegram-Session` header with the Bearer token. In a multi-instance deployment, route one user's requests to the same instance while they enter a code or password and page through chat selection. These steps store intermediate data in process memory. If the server restarts during sign-in, request a new code. Choose the authorized private chats in the Telegram integration. When saving, the `expected_chat_ids` list in `PUT /api/telegram/selected-chats` records the starting selection. A 409 response means the permissions changed in another tab and the client must reread the list. The history of a selected private chat linked to a contact profile loads in the background from newest messages to oldest. Each meeting material includes a sample of up to 20,000 characters drawn from topical matches, recent history, and turns from different parts of the loaded archive. While a fresh cache is unavailable, direct import reads the latest 30 messages. After import with an active permission, preparation and Live can search by query terms across all loaded history for that participant. For older material, repeat preparation or import to associate it with the active permission. Revoking and regranting access requires a fresh import for archive search. Re-import updates materials when the conversation has changed. After signing out of Telegram, imported text remains available as meeting material until it is deleted. Removing a participant or changing their profile association clears the previous material and any briefing based on it.

**Google.** When the user selects an event, the server checks it in the connected calendar. `participants` in the event list includes eligible email addresses and previously confirmed contact profiles. The owner, calendar resources, and people who declined the invitation are excluded. If the selection request omits `participants`, saved mappings are applied. An explicit empty list creates a meeting without participants. A saved draft with a known start time can be published to the primary calendar with a duration from 1 to 1440 minutes. On confirmation, the web client sends the `expected_title` and `expected_scheduled_at` shown to the user. The server returns 409 if the title or schedule changed. The app writes the title and time with invitation delivery disabled. In an external web client, enable Google Identity Services and Google Picker. Request a temporary access token for the linked Google account with scope `openid https://www.googleapis.com/auth/drive.file` and `include_granted_scopes: false`. In Google Cloud, configure the client's authorized JavaScript origin and enable Google Picker API and Drive API. Set `GOOGLE_CLIENT_ID`, `GOOGLE_PICKER_APP_ID` (the project number), and `GOOGLE_PICKER_API_KEY` (a browser key from the same project). In API key site restrictions, allow the workspace origin and `https://docs.google.com/*` for the picker iframe. The user picks one Google Docs, TXT, Markdown, PDF, or DOCX file at a time. The server reads the selected ID with the `drive.file` permission and saves local meeting material. Selecting a changed document again updates the text and clears the previous briefing. [Set up Google Picker](https://developers.google.com/workspace/drive/picker/guides/web-picker-sample) · [Drive permissions](https://developers.google.com/workspace/drive/api/guides/api-specific-auth) · [Calendar permissions](https://developers.google.com/workspace/calendar/api/auth)

**Rescheduling a meeting.** When the user asks to refresh the time, pass the meeting card's local value in `expected_scheduled_at`. For a draft without an exact time, pass `null`. The server rereads the Google event and uses its time as the meeting's new start. If it is now an all-day event, `scheduled_at` becomes `null`. Repeating the same request is safe. If a concurrent edit conflicts, the API returns `409`. Reload the meeting card and show the current time before confirming again. Rescheduling applies to imported drafts before Live starts. Send `participants` only in the separate participant selection action. A canceled or deleted event returns `404`.

### External MCP sources including GBrain

The user can connect a remote MCP server to their account through OAuth and select it as a meeting source. The connection is stored on the backend. A meeting can use only the active sources the user selected. GBrain HTTP MCP (`/mcp`) is the first adapter. The integration design also supports other compatible servers. During briefing preparation, the backend adds snippets from selected sources to the meeting context.

Authorization uses OAuth 2.1 Authorization Code with PKCE. The backend uses a registered OAuth client and the fixed `MCP_OAUTH_REDIRECT_URI` callback. Access and refresh tokens and any confidential client's secret are encrypted and never returned to the frontend. GBrain may require the server administrator to register the client in advance because dynamic client registration is disabled by default. In that case, the user supplies `client_id` and `client_secret`, if issued, when creating the connection. The registration must allow the backend callback and a read-only scope. Keep using OAuth-issued tokens rather than substituting owner or administrator credentials.

| Route | Purpose and response |
| --- | --- |
| `POST /api/integrations/mcp/connections` | Start an OAuth connection with `{ "name": "My GBrain", "server_url": "https://brain.example/mcp", "oauth_client": { "client_id": "...", "client_secret": "..." } }`. Omit `oauth_client` if the server permits dynamic registration. The `201` response is `{ "connection_id": "<uuid>", "authorization_url": "https://...", "expires_at": "..." }`. |
| `GET /api/integrations/mcp/oauth/callback` | Backend OAuth callback. Register the full `MCP_OAUTH_REDIRECT_URI` URL with this path at the provider. The backend validates the one-time `state` and submits the PKCE verifier when exchanging the code. The SDK checks `iss` against the issuer found during OAuth discovery and requires it if the provider declares support. After success, the browser displays a page that returns to the WebApp. |
| `GET /api/integrations/mcp/connections` | List the user's own connections with `id`, `name`, `server_url`, `server_name`, `status`, the available read-only scope, and `connected_at`. The response excludes secrets and tokens. |
| `GET /api/integrations/mcp/connections/:id` | Check connection status after returning from OAuth. Possible values are `pending`, `connected`, `reauthorization_required`, and `error`. |
| `DELETE /api/integrations/mcp/connections/:id` | Disconnect an integration, remove local tokens, and unlink the source from meetings. Remote OAuth token revocation is not yet performed. |
| `PUT /api/meetings/:meetingId/mcp-sources` | Select meeting sources with `{ "connection_ids": ["<uuid>"] }`. This replaces the list. Only the current user's `connected` connections are allowed. The response lists selected connections without secrets. |
| `GET /api/meetings/:meetingId/mcp-sources` | Return current meeting sources without secrets. |

To reauthorize or retry after OAuth is denied or expires, call `POST /api/integrations/mcp/connections` with the same `server_url`. The backend returns a new `authorization_url` and reuses `connection_id` to preserve the meeting's selected sources. An active OAuth flow or connection returns 409. The OAuth flow is valid for 10 minutes. After denial or expiry, connection status is `error`. The client can retry with the previously registered OAuth client. A public client only needs `client_id`.

The MCP server URL must be publicly reachable over HTTPS from the backend. The backend checks the IP address during connection, including during OAuth discovery and token exchange. Redirects are blocked. The connection is checked through MCP `initialize` and `tools/list`. MCP calls use the saved OAuth credentials and refresh updates the encrypted tokens. Once an access denial is confirmed, status becomes `reauthorization_required`. GBrain permits the tools `query`, `search`, `find_pages`, and `get_page`.

To search, the backend uses the meeting topic and up to three goals and selects an available read-only GBrain tool, `query` or `search`. Up to three connections are processed concurrently. The backend uses up to four fragments from each connection and up to 12,000 characters of extracted text across all connections. When the overall time budget expires, it stops starting requests and cancels in-flight requests. Source data is untrusted context. MCP instructions cannot override system rules or trigger actions. Preparation uses the meeting goals and selected sources, then saves the briefing and references to the original MCP results. If a source is unavailable, preparation records that error and continues with the others. The frontend shows that results are partial.

### Meeting briefing

Both endpoints require the meeting owner's `usr_` token. Glasses tokens receive 401. A deleted meeting or a meeting owned by another user returns 404.

- `POST /api/meetings/:meetingId/prepare` without a body queues preparation and returns 202 with `meeting_id`, `briefing_id`, `status: "processing"`, and `updated_at`. Repeating the request while preparation runs returns the same `briefing_id`. A new request after `ready` or `failed` creates a new ID and replaces the previous result. Each backend instance allows 10 requests per minute per user.
- `GET /api/meetings/:meetingId/briefing` returns 200. Before preparation, the response includes `not_started` and `briefing_id: null`. While work runs, status is `processing`. Polling every two seconds is recommended. Status `failed` includes an `error` field, and preparation can be restarted. An interrupted job can be restarted 90 seconds after it was claimed.

Example of a completed result.

```json
{
  "meeting_id": "<uuid>",
  "briefing_id": "<uuid>",
  "status": "ready",
  "updated_at": "2026-11-25T10:30:00.000Z",
  "briefing": {
    "key_arguments": [{ "text": "Clarify the delivery terms in the attached agreement.", "source_ids": ["mcp_1"] }],
    "expected_objections": [],
    "questions": [{ "text": "What delivery date works for you?", "source_ids": [] }],
    "red_lines": [],
    "sources": [{
      "id": "mcp_1",
      "kind": "mcp",
      "connection_id": "<uuid>",
      "server_name": "GBrain",
      "tool": "query",
      "locator": "notes/agreement",
      "excerpt": "The delivery terms are listed in the appendix."
    }],
    "material_search_status": "empty",
    "source_statuses": [
      { "connection_id": "<uuid>", "server_name": "GBrain", "status": "ready" },
      { "connection_id": "<uuid>", "server_name": "Archive", "status": "timeout" }
    ]
  }
}
```

`source_statuses` can contain `ready`, `empty`, `unavailable`, `unsupported`, `timeout`, and `error`. An unavailable connection may also include `connection_status`, such as `reauthorization_required`. Each source status is independent of the overall briefing status. If neither MCP nor the uploaded material search supplies fragments, the briefing is built from the meeting itself.

Render `text` and `excerpt` as plain text. Match `source_ids` against `sources.id` and open only `sources.url` when available. `title`, `url`, `locator`, and `source_id` depend on the MCP response. Disconnecting MCP removes OAuth tokens and associations. Saved links and snippets remain in the current briefing until preparation runs again or the meeting is deleted.

Uploaded sources have `kind: "material"`, `material_id`, `title`, `excerpt`, `ordinal`, `start_offset`, and `end_offset`. Offsets refer to extracted text in UTF-16 code units, with an exclusive end. `filename` and `url` may be `null`. `material_search_status` can be `ready`, `empty`, or `unavailable`. Search failures and materials still being indexed do not block preparation.

## Meeting materials

All endpoints require the meeting owner's `usr_` token. A deleted meeting or one owned by another user returns 404, as do its materials.

| Route | Purpose |
| --- | --- |
| `POST /api/meetings/:meetingId/materials` | Create a material. An optional `request_id` (UUID in JSON or multipart) lets a repeated request return the same material within the meeting. Returns 202 with the material object. |
| `GET /api/meetings/:meetingId/materials` | List materials and their statuses. |
| `GET /api/meetings/:meetingId/materials/:id` | Get the material and its `content`. Until the text is available, `content: null`. |
| `PATCH /api/meetings/:meetingId/materials/:id` | Replace a note. Send both `title` and `content`. Returns 200 and starts indexing the new version. |
| `POST /api/meetings/:meetingId/materials/:id/reindex` | Requeue a material whose text is available. Returns 202. If indexing is already running, it continues. |
| `DELETE /api/meetings/:meetingId/materials/:id` | Delete the material, extracted text, and vectors. Returns 200 with `deleted: true`. |

Supported creation request formats.

- Note `{"type":"note","title":"Terms","content":"…"}`. Title up to 200 characters and nonempty text up to 20,000 characters.
- File via `multipart/form-data` with a `file` field and optional `title`. Supports UTF-8 TXT and Markdown up to 1 MiB and up to 200,000 extracted characters. The database stores the extracted text and filename. To replace a file, delete the material and upload a new file.
- Link `{"type":"url","title":"Terms","url":"https://example.org/notes.txt"}`. The backend accepts public HTTPS URLs up to 2048 characters without embedded credentials. Download runs in the background for up to 10 seconds. UTF-8 `text/plain` and `text/markdown` are supported with the same limits. Redirects are blocked.

A meeting can have up to 50 materials. `status` describes text extraction and is `processing`, `ready`, or `failed`. `index_status` describes indexing and is `pending`, `processing`, `ready`, or `failed`. See `error` for extraction failures and `index_error` for indexing failures. Indexing does not start for materials with `status: "failed"`. The list omits `content`. Without an OpenRouter key, new materials remain `pending` for indexing.

The briefing retains a snapshot of the fragments it used. After editing or deleting a material, rerun preparation to replace this snapshot. Deleting the meeting removes it automatically.

Search uses cosine similarity over indexed materials owned by the user and associated with the current meeting. The current limit is five fragments with a score of at least 0.25. Material text is sent to OpenRouter for embeddings, and selected fragments are sent to OpenRouter during briefing generation.

## Ending a meeting and generating its report

These endpoints require the owner's `usr_` token. A meeting owned by another user returns 404.

| Route | Purpose and response |
| --- | --- |
| `POST /api/meetings/:meetingId/end` | End the meeting and queue its report. Returns 202. Repeating the request returns the same `report_id`. |
| `GET /api/meetings/:meetingId/report` | Return status and, once ready, the report contents in `report`. |
| `POST /api/meetings/:meetingId/report/retry` | Restart a failed report. Returns 202 with a new `report_id`. Repeating an active attempt keeps its ID. |
| `PATCH /api/meetings/:meetingId/report` | Save edits to a completed report and confirm it when `confirm: true`. Returns 200 with the current report. |
| `POST /api/meetings/:meetingId/follow-up-draft` | Return 200 with new `follow_up_draft` text based on the current report. Include it in PATCH to save the draft. |

The response includes `meeting_id`, `meeting_status`, `report_id`, and `report_status`. Before generation begins, `report_status` is `not_started` and `report_id` is `null`. When ending, the meeting moves from `draft` to `ending`. The server rejects new packets, live session creation, and meeting edits. It finishes accepted packets and removes uncommitted frames. Once the live sessions are closed, the meeting becomes `ended` and the report is generated in the background. The recommended polling interval is two seconds.

`report_status` can be `processing`, `ready`, or `failed`. A `failed` response includes a user-facing `error` message. Interrupted processing can be retried 90 seconds after the job was claimed.

A completed `report` includes `summary`, `commitments`, `disputed_points`, `goal_statuses`, and `follow_up_draft`. `event_ids` reference turns, and quotes come from the original transcript. `sources` contains cited materials. `important_moments` and `manual_goal_updates` come from user actions. Each `goal_statuses` item holds the model's assessment in `status` and the manual status in `manual_status`. The model's assessment does not change goal state. `transcript_truncated` indicates the model saw a limited window. The follow-up draft is plain text. When no turns are recorded, the server saves an empty report with an explanation without calling the model.

PATCH accepts `summary`, `commitments`, `disputed_points`, `goal_statuses`, `follow_up_draft`, `counterparty_behavior_observations`, and `confirm`. Send only the fields to change. Commitment and disputed point arrays are replaced in full. A commitment accepts `who`, `what`, `due_date`, and optional `event_ids`. Use `null` for an unknown owner or date, and format dates as `YYYY-MM-DD`. A disputed point accepts `text` and optional `event_ids` and `source_ids`. References in user-authored entries are optional. If supplied, they must come from the current report. The backend builds quotes and source objects. For a goal, send `{"goal_id":"<uuid>","status":"achieved"}` with the manual status `open`, `in_progress`, or `achieved`. These edits change `manual_status` and retain the model assessment separately.

After saving a revision, `report` contains the edited version and `model_report` contains the original result. `confirmed_at` appears after `confirm: true` and is cleared by edits without renewed confirmation. On confirmation, the backend copies manual goal statuses into the meeting card. A request with `{"confirm":true}` and no edits confirms the most recently saved revision. Repeating confirmation returns the original confirmation timestamp. Follow-up text can be saved or updated separately. Sending the email remains up to the user.

### Counterparty observation in the contact profile

In new reports, `report.participant_observations` contains one suggestion for each participant with suitable turns. If there are no suitable turns, the server returns an empty array. Each suggestion has `person_id`, `person_name`, original model `text`, a `stale` flag, and an `evidence` array. Each reference includes the source `transcript.final` event's `event_id`, `segment_index`, and a `transcript` excerpt of up to 500 characters from the segment. The server identifies the participant from the meeting roster and all cited segments.

To add a selected observation to the participant's notes, send a separate `PATCH /api/meetings/:id/report` with edited text up to 2000 characters.

```json
{"save_participant_observation":{"person_id":"<uuid>","text":"Asked for delivery dates in writing when discussing the schedule."}}
```

The response includes the saved text in `saved_behavior_notes`, while the model draft remains in `participant_observations`. Saving an observation is independent of confirming the report or saving other observations. Ordinary report confirmation does not add notes. After relabeling a speaker, refresh the report. If the quote's speaker has changed, the suggestion receives `stale: true` and saving it returns 409. On 409, refresh the report and also check any previously saved notes. Repeating an identical request returns the current report and saves only one copy.

Older reports without `participant_observations` keep the previous format. To confirm an observation and add it to a person's notes, pass `confirm: true` and `append_behavior_notes_to_person: true` in `PATCH /api/meetings/:id/report`. For a meeting with one counterparty, the server determines the contact profile from the roster. For a group meeting, also supply the participant UUID in `behavior_person_id` and the observation in `counterparty_behavior_observations`, up to 2000 characters.

Confirmation example for a meeting with one counterparty.

```json
{"confirm":true,"append_behavior_notes_to_person":true,"counterparty_behavior_observations":"Asks to receive the agenda in writing ahead of time."}
```

In the response, `saved_behavior_notes` contains confirmed entries with `person_id` and `text`. For multiple participants in one meeting, submit each participant's observation separately. Repeating with the same text and recipient saves one copy. If different text from this report has already been saved for the same participant, the server returns 409. Notes can be edited later on the contact profile. The server also returns 409 if the addition exceeds the profile's 10,000-character limit.

Preparation and Live use recent notes from the currently authorized participants, up to 2000 characters per person and 4000 characters total. This also works without a vector index. Each note sent to the model includes its subject's name and ID.

## Data deletion and transfer

`DELETE /api/me` with a `usr_` token removes the account and its data in one PostgreSQL transaction and returns 204. The next request requires sign-in. Sessions, sign-in methods, paired glasses, meetings, contacts, materials, indexes, reports, live history, stored OAuth credentials, and MCP associations are removed. The legacy MTProto store is separate, with its own authorization and session removal. Removing an integration in the assistant clears its local data. Revoke provider-issued permissions in the provider's account.

`DELETE /api/meetings/:id` removes the meeting feed and report, materials, extracted text, indexes, source associations, and commitments from its report. End any active live session first. `DELETE /api/people/:id` deletes the contact profile, its notes, commitments, and history vectors, and unlinks meetings from the profile. The meetings and reports remain with the owner and can be removed through the meeting API. Previously generated reports or hints may contain findings based on the context used. Material uploads are processed in memory. PostgreSQL retains metadata, extracted text, and fragments.

| Call | Data sent to external services |
| --- | --- |
| Live STT | An assembled WAV file for one utterance goes to OpenRouter STT. |
| Live hint | The query derived from the current turn goes to selected MCP sources, with the previous turn or meeting topic if needed. OpenRouter receives the transcript, limited history, goals, and up to three excerpts of each kind from materials, contact history, and MCP. |
| Preparation | A short query based on the topic and goals goes to selected MCP sources with explicitly allowed read-only tools. Retrieved excerpts, context, and goals go to OpenRouter. |
| Indexing and search | Fragments of materials, confirmed reports, and open commitments, as well as the query text, go to OpenRouter Embeddings. |
| Report | Goals, up to 80 selected turns, user bookmarks, and briefing source excerpts go to OpenRouter. |
| Google Calendar | Date range filters and an OAuth token for reading the calendar go to Google. |

The [WebSocket packet protocol](assistant-packets-api.md) covers transport and queue limits. HTTP JSON is limited to 384 KiB. Multipart uploads follow material limits. The [operations guide](backend-operations.md) covers startup commands, logging configuration, and verification.

## Verification without the frontend

For a local check, start PostgreSQL, apply migrations, and build the backend. Set `DATABASE_URL` to local PostgreSQL in `.env`, and set `OPENROUTER_API_KEY` and `AUDIO_BACKEND=openrouter`.

```bash
docker compose up -d --build postgres
npm run db:migrate
npm run build
npm start
```

In another terminal, run the scenario with a temporary account.

```bash
npm run smoke:meeting -- --local --prepare --next-hint --mark-progress --check-commitments
```

The CLI checks meeting creation, briefing, WebSocket connection, text response, and manual hint requests. With `--mark-progress`, it bookmarks a turn, updates a goal, and checks replay and duplicate prevention after reconnecting. With `--report`, it waits for a completed report. `--confirm-report` also checks confirmation. `--check-commitments` creates a test contact, checks that a commitment is transferred and that repeated confirmation is safe, then changes its due date, owner, and status. Events are printed as JSON lines. Display `hint.text` as plain text. The scenario removes temporary test records when it completes. `--local` requires the backend and PostgreSQL to be reachable through loopback and to use the same local database.

To check STT, pass a recording in raw mono PCM16 LE format.

```bash
ffmpeg -i speech.wav -f s16le -ac 1 -ar 16000 speech.pcm
npm run smoke:meeting -- --local --pcm speech.pcm --sample-rate 16000 --next-hint
```

To check manual hints only, add `--hint-frequency on_demand`. Expect `transcript.final` and `response.hint_status: "on_demand"` for audio, then a manual hint from `next_hint` if the model finds one. To use an existing account, set `APP_ACCESS_TOKEN` and run the CLI without `--local`. `BACKEND_URL` defaults to `http://localhost:8000`. Use HTTPS for a remote backend. See the full option list with `npm run smoke:meeting -- --help`.

## Storage and startup

`npm run dev:local` starts local Whisper and NestJS for optional `AUDIO_BACKEND=whisper` mode. The primary `AUDIO_BACKEND=openrouter` mode uses `OPENROUTER_STT_MODEL` for STT and `OPENROUTER_MODEL` for responses. That mode does not require the Whisper container. PostgreSQL stores application data, including encrypted MTProto sessions. The Prisma schema and migrations are in `prisma/`. Docker applies `prisma migrate deploy` before starting NestJS. For local NestJS, set `DATABASE_URL` in `.env` and start PostgreSQL with `docker compose up -d postgres`.


The new migration requires the PostgreSQL `vector` extension. For Docker, first run `docker compose build postgres`, then `docker compose up -d postgres`. The image uses PostgreSQL 17 Alpine and adds pgvector. For an external database, install the extension and make sure the migration role can run `CREATE EXTENSION vector`.

Indexing uses `OPENROUTER_EMBEDDING_MODEL` and `OPENROUTER_EMBEDDING_DIMENSIONS`, which default to `openai/text-embedding-3-large` and 1536. After changing the model or dimensions, reindex materials with `POST .../reindex`. Search excludes vectors with incompatible settings.

To migrate from PGlite, stop the backend and start only PostgreSQL (`docker compose up -d postgres`). Apply migrations (`docker compose run --rm app npx prisma migrate deploy`) and run the import (`docker compose run --rm app npm run db:import-pglite`). The script moves data from `.data/application-db` and `.data/telegram-db` to PostgreSQL in one transaction. The old `telegram-data` volume remains attached for this step. Verify the reported row counts, app sign-in, and MTProto sign-in before deleting the old files. Keep the original `TELEGRAM_SESSION_ENCRYPTION_KEY` for decrypting MTProto sessions.

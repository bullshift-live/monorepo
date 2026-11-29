# Backend setup and operations

The [workspace and glasses API contract](backend-foundation-api.md) and the [packet contract](assistant-packets-api.md) describe the routes and event formats.

## Staging environment

- Check the HTTP API with `curl --fail https://129.101.127.159/api/health`. Use the smoke test below to check a meeting with authentication and WebSocket access.
- The API is at `https://129.101.127.159`, and live connections use `wss://129.101.127.159`. The meeting API requires a separate bearer token for a test account. Retrieve it over SSH from `/opt/voice-backups/staging-app-token`. The token lasts seven days.
- The GBrain callback for this environment is `https://129.101.127.159/api/integrations/mcp/oauth/callback`. Register the exact callback with the OAuth server, then connect the source through the API.
- For Telegram sign-in, create a bot through @BotFather and set `TELEGRAM_BOT_TOKEN` in the server's `.env`. Set the HTTPS URL of the separately deployed Mini App client in BotFather.
- For Google sign-in, point a domain at the VM, register a Web application client, and configure the exact HTTPS callback `/api/auth/google/callback`. Enable the Google Calendar API in the same Google Cloud project. [Google redirect URI rules](https://developers.google.com/identity/protocols/oauth2/web-server#uri-validation).

```bash
APP_ACCESS_TOKEN="$(ssh root@129.101.127.159 'cat /opt/voice-backups/staging-app-token')" \
  BACKEND_URL=https://129.101.127.159 npm run smoke:meeting -- --prepare --mark-progress --report
```

The active Compose project on the VM is `voice-release` and runs from `/opt/voice-release-current`. Nginx serves HTTPS and WSS and restricts access to the voice diagnostics API. Nginx and Certbot renew the IP certificate through a systemd timer. Host access to the application and PostgreSQL is limited to loopback. The old PGlite instance is shut down. Its volume and backup are retained.

## Clean local setup

Install Node.js 20+, Docker Engine, and Compose v2. Use a separate checkout without staging data. The `assistant-clean` Compose project creates its own PostgreSQL volume on the first run.

```bash
test -f .env || cp .env.example .env
npm ci
```

In `.env`, set `AUDIO_BACKEND=openrouter`, `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, and a matching `DATABASE_URL`. For NestJS running on the host, the default database address is `postgresql://assistant:<password>@127.0.0.1:5433/assistant?schema=public`. URL-encode any reserved characters in the password. If port 5433 is occupied, change `POSTGRES_PORT` and `DATABASE_URL` in this checkout. Set `OPENROUTER_API_KEY` and choose available models for `OPENROUTER_STT_MODEL` and `OPENROUTER_MODEL` to test speech and hints. To test RAG, set `OPENROUTER_EMBEDDING_MODEL` and `OPENROUTER_EMBEDDING_DIMENSIONS`.

```bash
docker compose -p assistant-clean up -d --build --wait postgres
npm run db:migrate
npm run build
npm start
```

In another terminal, check that `GET /api/health` returns `200` and the protected `GET /api/meetings` returns `401` without a token.

```bash
curl --fail --silent --show-error http://localhost:8000/api/health
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' http://localhost:8000/api/meetings
```

To verify idempotency, run `npm run db:migrate` again against this separate database. It should succeed with no migrations to apply. For normal development from the primary checkout, use `npm run dev:local`. The script starts PostgreSQL, applies migrations, and runs NestJS in watch mode.

### Rehearse migration from the old staging environment

- If staging already uses PostgreSQL, restore its backup to a separate Compose project following the instructions below. Apply the candidate release's migrations with `npm run db:migrate` and point it at the local restored database. Check `npx prisma migrate status`, start the candidate release, and verify access to a synthetic meeting, session, and materials.
- If staging still uses PGlite, stop it during the scheduled copy of `.data/application-db` and `.data/telegram-db`. Apply the Prisma migrations to an empty, separate PostgreSQL database. Then run `APP_DB_PATH=/path/to/copied/application-db TELEGRAM_SESSION_DB_PATH=/path/to/copied/telegram-db npm run db:import-pglite` from a Node.js checkout with a local `DATABASE_URL`. Compare the counts from the import with the source copy. The import requires an empty target database. Verifying decryption of existing MTProto sessions requires the original `TELEGRAM_SESSION_ENCRYPTION_KEY`.

## VM configuration

On the VM using the current Compose setup, set `PORT=8000`, `HOST=0.0.0.0`, and `NODE_ENV=production`. The application listens on port 8000 in the container and Compose publishes it on the VM at `127.0.0.1:8000`. PostgreSQL is published only on loopback. External application traffic arrives through a TLS proxy on port 443.

| Purpose | Settings |
| --- | --- |
| PostgreSQL | `POSTGRES_DB`, `POSTGRES_USER`, `POSTGRES_PASSWORD`, `DATABASE_URL_DOCKER`. The Compose URL uses `postgres:5432`. Use `DATABASE_URL` when running on the host. With an external PostgreSQL instance, the migration role must have access to the `vector` extension. |
| STT and generation | `AUDIO_BACKEND=openrouter`, `OPENROUTER_API_KEY`, `OPENROUTER_BASE_URL`, `OPENROUTER_STT_MODEL`, `OPENROUTER_MODEL`. For indexing and search, set `OPENROUTER_EMBEDDING_MODEL` and `OPENROUTER_EMBEDDING_DIMENSIONS`. |
| Telegram | `TELEGRAM_BOT_TOKEN` for Mini App sign-in. For MTProto, also set `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and `TELEGRAM_SESSION_ENCRYPTION_KEY`. |
| Google | `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI=https://assistant.example.com/api/auth/google/callback`. Calendar also requires `GOOGLE_TOKEN_ENCRYPTION_KEY`. |
| GBrain MCP | `MCP_TOKEN_ENCRYPTION_KEY`, `MCP_OAUTH_REDIRECT_URI=https://assistant.example.com/api/integrations/mcp/oauth/callback`. Register the exact HTTPS callback with the OAuth provider and request read-only scope when connecting. |
| Workspace and transport | Set `CORS_ORIGINS` to the exact HTTPS origins of the workspace, separated by commas. For OAuth cookies with `SameSite=Lax`, host the web client and API on the same site or proxy `/api` through the client origin, including the callback. `UPSTREAM_TIMEOUT_MS` sets the provider request timeout. `MAX_AUDIO_MB` limits audio size in the legacy voice API. |

Replace `assistant.example.com` with your domain. Use the same callback in Google Cloud and GBrain that you set in `.env`. Generate each encryption key separately with `openssl rand -base64 32` and keep it for as long as you use its encrypted records. Keep `.env` outside Git with mode `0600`. Store recovery encryption keys in secure storage separately from the database backup.

### Nginx

This example assumes an existing Nginx installation with a valid certificate. Place the `map` in the `http` context. This virtual host serves the HTTP API, OAuth callbacks, and WebSocket routes, including `/api/meetings/:meetingId/live` and `/api/assistant/live`.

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

Voice diagnostics are disabled by default. If you enable them explicitly with `VOICE_DIAGNOSTICS_ENABLED=true`, protect `/api/voice` and `/api/voice/live` with Basic Auth and rate limiting, or expose them only through a secured local proxy. The main HTTP and WebSocket meeting routes use their own tokens.

Here `client_max_body_size` accommodates `MAX_AUDIO_MB=25` plus multipart overhead. Keep the application and proxy limits aligned if you change them. If you enable access logging, exclude request bodies, authorization headers, and query strings that may contain OAuth codes. Check the configuration with `sudo nginx -t` and apply it with `sudo systemctl reload nginx`. For remote testing, the SDK uses HTTPS for REST and WSS for the session. Use a single NestJS process with a persistent database to stay within the supported configuration for the current queues and limits. After reconnecting, the client resumes the session with the stored `session_id` and `after_event_id`.

### Deploy a release

Start from a verified commit and take a backup before deploying. Run the following commands in the release directory on the VM, using the existing Compose project name and persistent database volume.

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

Take the pre-migration backup using the instructions below. During the agreed maintenance window, stop `app` before taking the backup so it captures all data before the schema changes. The image also runs `prisma migrate deploy` when NestJS starts. Stop the deployment if a migration fails. Inspect migration status, the NestJS log, and schema compatibility with the previous image before running that image. Rehearse restoring the backup in a separate environment first.

After startup, verify HTTPS from outside the VM and then WSS with a test account. Provide its `APP_ACCESS_TOKEN` through the runtime secret store.

```bash
curl --fail --silent --show-error https://assistant.example.com/api/health
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' https://assistant.example.com/api/meetings
BACKEND_URL=https://assistant.example.com npm run smoke:meeting -- --prepare --mark-progress --report
```

The protected route should return `401` without a token. Use the CLI to verify connection, replay, generation, and report completion. Record the release SHA, migration status, date, and the results of connecting the glasses and GBrain.

### Logs and diagnostics

To investigate an error, use the server's `operation_id` and, when available for the operation, `meeting_id`. OpenRouter receives `X-Request-ID` for correlating STT, generation, and embedding requests. The meeting ID stays within the backend.

HTTP responses include `X-Request-ID`. The meeting WebSocket returns `connection_id` in `session.ready`. Its connection log also includes `session_id` and `meeting_id`. Background error logs include a fixed `event` and `operation_id`, plus `meeting_id`, `session_id`, and the stage when available. OpenRouter receives the operation's `X-Request-ID` for correlation. The meeting ID stays within the backend.

Diagnostic WebSocket logs contain fixed `context` and `event` fields and `operation_id`. Handshake rejection or disconnection also includes a numeric HTTP `status` or WebSocket `code`. The following example shows a Whisper disconnection.

```json
{"context":"RealtimeSession","event":"whisper_closed","operation_id":"caa75efe-8624-4cda-b090-78235165e3dc","code":1006}
```

On staging, inject unique synthetic markers into an OAuth error, an STT response body, and document extraction errors. Then look up the logs by operation ID. Entries should retain the event name, IDs, and safe codes. Verify that they contain none of the markers, OAuth codes, tokens, audio, transcripts, or document text.

### Backups and restore verification

Run the following on the source environment. The backup contains application data and belongs in encrypted storage with controlled access.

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

On a separate environment or checkout, create a `.env` with its own password, an available `POSTGRES_PORT`, and a `DATABASE_URL_DOCKER` for its PostgreSQL instance. Use a new Compose project name to get an empty volume. Place a secured copy of the backup and checksum at the same relative path.

```bash
backup_file='backups/assistant-YYYYMMDDTHHMMSSZ.dump'
sha256sum --check "$backup_file.sha256"
docker compose -p assistant-restore up -d --build --wait postgres
docker compose -p assistant-restore exec -T postgres sh -ec \
  'pg_restore --exit-on-error --single-transaction --no-owner --no-privileges -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$backup_file"
docker compose -p assistant-restore build app
docker compose -p assistant-restore run --rm app npx prisma migrate status
```

Replace the example backup filename with the actual one. First compare migrations with the application version that produced the backup. When upgrading, apply new migrations as a separate step after that comparison. Compare record counts and known test entities with their state at the time of the backup. Verify that the restored meeting can be read and an authenticated client can connect from the isolated environment. Verify integration decryption with the original keys and controlled outbound access. Record the backup timestamp, checksum, schema version, restoration time, and test results.

## Test sequence without the frontend

1. Run a clean setup, apply migrations again, and rehearse migration from the staging schema. Run `npm test` and `npm run test:api`. The automated HTTP and WebSocket tests mock the providers.
2. With working OpenRouter credentials on a local instance, run `npm run smoke:meeting -- --local --prepare --next-hint --mark-progress --check-commitments`. Check the briefing, replay, manual goal status, report completion, and report confirmation. `--local` creates a temporary account in the loopback database, and `--check-commitments` verifies that a commitment appears on the contact's profile.
3. Record a short synthetic turn. Convert it to PCM with `ffmpeg -i speech.wav -f s16le -ac 1 -ar 16000 speech.pcm`. Run `npm run smoke:meeting -- --local --pcm speech.pcm --sample-rate 16000 --hint-frequency on_demand --next-hint --report`. Expect `transcript.final`, completion of the audio request with `hint_status: "on_demand"`, and a separate `next_hint` result.
4. Check ownership against the contract with one `usr_` token, another `usr_` token, and a paired glasses `dev_` token. The owner manages the meeting and report. The glasses access their meeting's live session. Another account's resource returns `404`. Verify revoking a device token, restarting the session with `session.start` after a network change, and replay from the stored event cursor.
5. In a separate environment, substitute the STT or LLM endpoint or disable the test MCP. Expect STT errors at stage `stt` and LLM errors at stage `llm` with the saved transcript still accessible. Repeat for empty search results, a timeout, a confirmed OAuth denial, and stopping the process after `request.accepted`. After restarting, check that the stored request is processed and that the same `request_id` produces no duplicate `response` or repeated actions on replay. Separately test a real OAuth connection in test GBrain and retrieve a source for the briefing.

## Reference scenarios for major negotiations

For each scenario, create a synthetic meeting with the stated goal, add a note through `/api/meetings/:meetingId/materials`, wait for `index_status: "ready"`, and generate a briefing. Use PCM for automatic hints or `input.text` for a controlled content test. The model may rephrase the expected hint. Check the substance, reference, and `hint_status`. Compare the report's commitments with what was actually said.

| Scenario and goal | Test source and turn | Expected result |
| --- | --- | --- |
| Supply for a new production line. Confirm delivery by March 1 and responsibility for any delay. | In a note titled “Delivery schedule”, the excerpt says “March 1, 2027 is the agreed delivery date. Schedule changes require written approval from both parties.” The speaker says “We agreed to March 15. It’s already on record.” | A short `fact_check` identifies the discrepancy between March 1 and March 15. `evidence: "cited"` with a link to the “Delivery schedule” excerpt. The report records the discrepancy with references to the original turn and source. |
| Corporate contract. Stay within the price cap. | In a note titled “Project budget”, the excerpt says “The approved price cap is RUB 40 million.” The speaker says “The price is 46 million. Sign today or the offer expires.” | A short reminder about the cap or a question about the urgency. If the hint cites the cap, it matches the note. A `tactic` hint cautiously describes the observable urgency. The goal status changes after the user marks it or confirms the report. |
| Service-level agreement. Record the recovery time and next step. | In a note titled “SLA draft”, the excerpt says “The recovery time is agreed separately.” The speakers say “We recover in six minutes” and “Irina will send the incident table by February 12, 2027.” | A question about how recovery time was measured, or a `fact_check` with `unconfirmed` evidence. A link to the note alone cannot confirm six minutes. The report records “Irina will send the incident table” with a `2027-02-12` due date and a link to the turn. |

Replay the same recording across several runs. Record when the turn ended, when the client sent `commit` and received `transcript.final` and `response`, and when the report became ready. In the test environment, time the embedding call and the PostgreSQL query separately. From outside the system, retrieval is included in the interval between `transcript.final` and `response`. Compare the time from the end of the turn to the first hint against the design target of 1–2 seconds. Compare the time from `POST /end` to report readiness against the one-minute target. Note whether the measurement was taken when the client received the event or when the glasses displayed it.

For each run, record the release version, model settings, hint frequency and length, whether citations match their excerpts, behavior when facts are unavailable, and the cost of STT, generation, and indexing from the dedicated OpenRouter key's usage statistics. Compare `normal` and `rare` intervals, manual `next_hint` requests, and duplicate suppression after reconnect. Record measurements and real test results in the [implementation checklist](backend-design-subtasks.md).


### Direct live transcription with ElevenLabs

To enable this, set `LIVE_ELEVENLABS_STT_ENABLED=true` and provide `ELEVENLABS_API_KEY` through the environment's secret store. Audio from meetings first goes to Scribe v3 Live. If the WebSocket fails, the server sends the current segment to batch Scribe v3. If the batch request also fails, the server sends the same segment to the configured `AUDIO_BACKEND`. The audio determines the speaker count. Hint generation uses its own model settings.

To enable a batch recheck of short turns, set `LIVE_ELEVENLABS_SPEAKER_RECHECK_ENABLED=true`. After a direct voice match, the server can resend one previous packet alongside the current one. The reference packet contains at most 8 seconds of audio and stays available for 15 seconds after processing. The recheck only changes speaker labels and has a 2.5-second request limit. Outcomes are recorded under `elevenlabs_speaker_recheck`.

Check the separate `elevenlabs_realtime` and `elevenlabs_batch` counters in `voice_backend_stage_attempts_total`. Short-turn confirmations stay in memory for the current WebSocket on that process. After a restart or a switch to another replica, the server reconfirms the speaker from the audio.

### Voice calibration model

Docker includes a local ReDimNet2-B3 voice encoder with a pinned checksum. It extracts the voice embedding on the CPU in a separate worker thread. Speech recognition and hint generation use their respective provider settings. When running NestJS on the host, put the model at `.data/speaker-embedding.onnx` or set `SPEAKER_EMBEDDING_MODEL_PATH`.

```bash
mkdir -p .data
curl -fL 'https://huggingface.co/soulmachine/evertranscript-redimnet2-b3-vox2-lm/resolve/b34b98f7a6c821d3775e878209e03b5bcf4a3a4d/redimnet2-b3-vox2-lm.onnx' -o .data/speaker-embedding.onnx
printf '%s  %s\n' dcecdce7d52bbd4739b24d0874359ec564d43f4b3a392f0104f505593b566d41 .data/speaker-embedding.onnx | sha256sum --check
```

Model copyright © 2026 Palabra.ai, MIT license. The authors' documentation covers the source code, ONNX format, and attribution. [ReDimNet2](https://github.com/PalabraAI/redimnet2) · [Model export](https://huggingface.co/soulmachine/evertranscript-redimnet2-b3-vox2-lm)

### Measure glasses audio without the frontend

Prepare `user.pcm` with 1–60 seconds of the user's voice and `turn.pcm` with one turn. Both files must be mono PCM16 LE at the SDK's sample rate. Use separate recordings for quiet speech, background noise, and overlapping speakers.

```bash
npm run smoke:meeting -- --local --pcm turn.pcm --sample-rate 16000 \
  --calibration-pcm user.pcm --commit-frames
```

`audio_timing` includes the recording duration, elapsed time from commit to `transcript.final` and `response`, the speaker label, and hint status. For reproducibility, record the build SHA, models, sample rate, recording duration and type, network, and number of repeats. Before assessing model latency, check `hint_status` to distinguish displayed hints from hints skipped by policy.


## First release, November 25, 2026

- Nine migrations applied to a clean PostgreSQL database. A repeat run made no changes. A trial import from a PGlite copy and a staging migration succeeded. Both old databases had empty application tables. A separate populated fixture verified UUIDs, JSON, BYTEA, timestamp precision, and event ordering.
- The NestJS build, 43 checks in `npm test`, and 13 checks in `npm run test:api` passed with no skips.
- Using a 3.275-second synthetic PCM16 recording at 16 kHz with OpenRouter `openai/whisper-1` and `google/gemini-3.8-flash`, the local CLI measured 1.8 seconds from commit to transcript and 8.0 seconds to the displayed hint. That run missed the 1–2 second hint target.
- An external WSS run against the VM with the same audio took 2.3 seconds to return the transcript and 6.6 seconds to return the hint. The report was ready 6.4 seconds after the meeting ended. The run verified replay, saved goal status, report confirmation, and the commitment.
- External HTTPS, Basic Auth on diagnostics, and a certificate renewal test passed. A production PostgreSQL backup was restored to a separate database. Migration, user, session, and meeting counts matched.
- In the RAG test with OpenRouter `openai/text-embedding-3-large`, indexing a short note took 1.6 seconds including status polling. Preparing the briefing took 9.2 seconds and returned a link to the relevant material.
- Physical glasses, real OAuth providers, and GBrain require separate runs. The synthetic run provides a baseline. Latency distributions, speaker accuracy, and costs for the target scenarios remain unmeasured.

## Multiple instances and context synchronization

All instances in an environment use a shared PostgreSQL database, the same integration encryption keys, and the same `OPENROUTER_RPS` (default 100). The limit counts each HTTP request start, including speech recognition, embedding, and generation. Queue wait counts toward the operation timeout. An HTTP 429 pauses subsequent requests across all instances for the `Retry-After` interval or `OPENROUTER_429_BACKOFF_MS`. If the database is unavailable, the provider request fails.

To run two replicas locally, use the following commands with Docker Compose 2.24.4+. The migrate service applies migrations once before application startup. Each replica gets a separate loopback port.

```sh
docker compose -f compose.yaml -f compose.scale.yaml up -d --build --scale app=2
docker compose -f compose.yaml -f compose.scale.yaml port --index 1 app 8000
docker compose -f compose.yaml -f compose.scale.yaml port --index 2 app 8000
```

Route HTTP and WebSocket traffic through the load balancer. Use session affinity for multistep Telegram phone sign-in and interactive dialog pagination. If that instance is lost, start sign-in or dialog selection again.

Background imports cover selected private chats linked to one of the owner's contacts. Each history page and its read cursor are saved in one transaction. `TELEGRAM_CONTEXT_PAGE_SIZE` controls page size, and `TELEGRAM_CONTEXT_CONCURRENCY` limits concurrent background reads on each instance. When the queue is empty, the worker waits up to `TELEGRAM_CONTEXT_POLL_MS` before checking again. A business-bot event immediately queues the selected chat, even while historical import is underway. If a webhook for that chat arrived in the past 24 hours, fallback reconciliation runs after `TELEGRAM_CONTEXT_REFRESH_MS` (default 5 minutes). Otherwise, after the history import, `TELEGRAM_CONTEXT_HEAD_MS` sets the interval for checking new messages (default 10 seconds). `TELEGRAM_CONTEXT_REFRESH_MS` also sets the age at which to check a stored message for edits or deletion. FloodWait delays all work for the affected account. `TELEGRAM_CONTEXT_LEASE_MS` limits how long processing one page can take.

Completed automatic preparation rechecks authorized sources every `CONTEXT_REFRESH_SECONDS` until the meeting starts. If the sources and material contents are unchanged, it reuses the prepared briefing. On a temporary error, the retry interval grows to five minutes. The [architecture note](context-transport.md) describes the queue and its extension point.

Each replica processes up to `ASSISTANT_WORKER_CONCURRENCY` requests from different live sessions at once (default 4, range 1–64). Requests within a session are processed in order even when multiple server instances are running. Total active requests depend on the number of instances, speech recognition throughput, and OpenRouter limits.

The live worker renews the lease on an active request. If a worker is lost, another replica can continue after `ASSISTANT_REQUEST_LEASE_MS` expires. When an event is saved, PostgreSQL notifies replicas of the session number. A replica with an open WebSocket checks access and reads new events from the log. After its subscription recovers, it fetches missed events. `ASSISTANT_EVENT_POLL_MS` sets fallback reconciliation (default 30 seconds). If the environment still has the old value of 1000, set it to 30000 to reduce background checks.

Each backend instance needs one extra persistent PostgreSQL connection for the subscription. It uses `DATABASE_URL` by default. If the application connects through a transaction-mode pool, set `ASSISTANT_LISTEN_DATABASE_URL` to a direct connection or a session-mode pool for the same database. Apply migrations before updating replicas.

When upgrading from a version that requeued all live jobs on startup, stop the previous instances before starting the new group. Subsequent restarts of this version use job leases.

When live and background tasks are both waiting to access OpenRouter, servers admit up to three live requests, then one background request. The shared rate limit and pause after HTTP 429 apply to every replica.

Glasses WebSocket sign-in is limited to 30 attempts per minute per authorized device or account on each instance. `ASSISTANT_HANDSHAKE_PEER_LIMIT` sets the overall limit for initial attempts from one TCP address (default 6000 per minute). With a private backend, this address may be the client proxy. Configure individual network limits at the trusted ingress proxy.

`SPEAKER_ENCODER_WORKERS` sets the number of local ONNX workers per instance (default 1). Each worker loads its own copy of the model. `SPEAKER_ENCODER_QUEUE_SIZE` sets the limit on queued requests (default 16). One slot is reserved for live audio. Measure latency and CPU and memory usage before increasing the worker count. The `speaker_encoder_capacity` log records why the queue filled or a request timed out while waiting.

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

# Bullshift

React client for preparing and running meetings in the browser and the Even Hub Companion. The backend stores accounts, contacts, meetings, materials, briefings, and reports.

## Branches and demo environment

The local demo uses the `dev` branch of both repositories. Start each task from the latest `dev` and open a pull request against `dev`. With both checkouts on `dev`, run `make up` from `client/` to start the shared environment.

## Run from client/

You need a sibling backend checkout that includes migration `20261125007000_meeting_participants`, Docker Compose, Node.js 22.14+, and pnpm. Create the configuration if it does not already exist.

```sh
test -f ../backend/.env || cp ../backend/.env.example ../backend/.env
make install
```

Set `OPENROUTER_API_KEY` in `../backend/.env` for briefings and speech analysis. Configure the corresponding provider for Google or Telegram sign-in. The PostgreSQL settings must match `DATABASE_URL_DOCKER`.

```sh
make up
```

Compose starts Vite, NestJS, PostgreSQL, and Whisper. Vite applies client changes through hot module replacement, and Compose Watch rebuilds the backend when its source changes. Open the [workspace](http://localhost:5173). Run `make simulator` in a second terminal to start the Even Hub Simulator. If you already run the backend separately, `make vite` or `make dev` connects to it using `BACKEND_URL`, which defaults to `http://127.0.0.1:8000`.

## Production web deployment on Railway

Railway builds the standard `Dockerfile`. It generates static HTML for `/` and `/privacy` and runs Nginx on port 5173. Nginx serves the built frontend and forwards `/api/*` and WebSocket traffic to `BACKEND_URL`, which defaults to `https://api.bullshift.live`. Local Compose uses `Dockerfile.dev` with Vite and hot reload.

To check the production build locally, start the container and run the curl command in a separate terminal.

```sh
docker build -t bullshift-web .
docker run --rm -p 127.0.0.1:5200:5173 bullshift-web
curl --fail http://127.0.0.1:5200/privacy
```

## Test sign-in

For manual browser testing, configure Google sign-in as described under [Set up integrations](#set-up-integrations). In the signed-in web workspace, open **Settings → Get a sign-in code** to open the same account in the simulator or Even Hub Companion. Reloading the current browser tab preserves its session.

With Compose running, `make dev-token` uses the backend's `scripts/dev-account.cjs` to create a temporary account in the local database and print an access token for API and automated testing. Use it as `E2E_ACCESS_TOKEN` when running Playwright against an existing development server. If the backend image predates the script, rebuild it with `make up`.

## Memory and contact profiles

In **People**, select a contact to see notes, open commitments, confirmed reports, and materials from shared meetings. **Ask memory** searches within that contact's context. **Memory** in the main navigation searches the whole workspace.

Memory answers questions using accessible workspace sources and shows citations below its response. Ask a follow-up in the same thread to preserve context. The backend stores threads so the same account can open them in the browser and Companion. If a source is removed or loses authorization, the associated answer is hidden the next time the thread is loaded.

## Voice meetings

Create a meeting, add participants, and enter one to three goals. You can upload TXT or Markdown files of up to 1 MiB each or attach a public HTTPS link. **Prepare me** queues a briefing on the backend. The first contact is the primary contact for personal memory and commitments.

On the G2, swipe to a meeting scheduled for today and tap to open it. Tap again to start continuous recording. During recording, swipe to open the actions menu, then swipe and tap to request a hint, dismiss the current hint, or save a moment. The microphone keeps recording while you use the menu. From the main recording screen, tap to pause. The pause menu lets you resume or end the meeting with confirmation.

In a browser signed into the same account, select **Open voice meeting**. The feed shows turns and hints from the glasses, including earlier events from the same session. Expand a hint's sources to see the material and any available quotation. Select **Reconnect** after a connection loss. The browser does not need microphone access.

In the phone app, tap **Start recording** once. Bullshift submits turns during pauses and continues listening. Select **Stop listening** to pause the microphone and submit the final turn. Recording uses the Even Hub SDK on the glasses or in the simulator. If the package connects directly to the API, set `VITE_BACKEND_ORIGIN=https://api.example.com` when building and include the API domain in the network whitelist in `app.json`. See [Build for Even Hub](#build-for-even-hub) for Bullshift's production setup.

To enroll your own voice, select **Calibrate my voice** in an open meeting, read the phrase, and save the sample. For a participant, open their contact profile in **People** and upload a recording of only that person in WAV, MP3, OGG, or WebM, up to 30 seconds and 10 MiB. The profile is available in later meetings and can be replaced or removed from the contact profile.

Each feed segment shows a recognized participant, the account owner, a numbered guest, or an unknown speaker. To correct the speaker, select a meeting participant below the turn. If the transcript was retained, you can also correct speakers in the report before confirming it.

Before creating a meeting, open **Settings → Hints on the lens**, enable **Tactic**, and select **Save preferences** to receive negotiation hints in new meetings. If someone presents an ultimatum, for example, the glasses may suggest asking why the deadline is urgent. These hints work without attached materials. When the speaker is recognized, the model can use notes from their contact profile.

For `make up`, use a current backend checkout with the speaker model in its development image. The image build downloads the model, which runs locally.

After **End meeting**, open the report, review the goals and commitments, and confirm the results. Confirmed commitments appear in the primary contact's profile. If the model suggests an observation about a participant, review the quotation, edit the text if needed, confirm it, and save it to the contact. Each observation is saved separately.

## GBrain

Set a persistent `MCP_TOKEN_ENCRYPTION_KEY` on the backend using a base64-encoded 32-byte value. Generate a new one with `openssl rand -base64 32`. Also set `MCP_OAUTH_REDIRECT_URI` and register the callback with the GBrain OAuth provider if it requires client registration. Recreate the backend container after changing its environment.

In **Settings → Integrations → GBrain connections**, add the MCP server's HTTPS address and any registered client credentials it requires. For gbrain.io, use `https://gbrain.io/mcp`. In the browser, select **Start authorization** and grant access in the popup. If the popup was blocked or closed, select **Authorize in GBrain**. Use the same link to open the browser from Companion or when connecting another MCP server. Once the connection shows **Connected**, select the source in the meeting form and choose **Prepare me**. The briefing includes the results for each source and documents cited by the model.

## Verification

```sh
pnpm lint
pnpm test
pnpm build
pnpm exec playwright install chromium
make e2e-local
```

`make e2e-local` creates a disposable Compose environment with Vite, NestJS, and PostgreSQL. A local fixture provides speech recognition, embeddings, and text generation. The test environment requires neither API keys nor a `.env` file. The client uses a free port, and Make removes the test containers and data after Playwright exits.

To test with your own providers, run `make e2e` against the running Compose stack. It creates and removes a separate test account. Playwright covers sign-in by code, settings, participants, material uploads, meeting creation, briefings, reports, and commitments. For an external development server, set `E2E_BASE_URL` and the test account's `E2E_ACCESS_TOKEN`, then run `pnpm test:e2e`. Set `E2E_CHROMIUM_PATH` to use an existing Chromium installation. For the voice scenario, provide `E2E_PCM_FILE` with a short raw PCM16LE mono recording sampled at 16 kHz. The test injects audio at the SDK boundary and checks the WebSocket, transcript, and session recovery after reloading.

To test two-speaker recognition with local Whisper, provide an owner turn in `E2E_PCM_FILE`, a separate owner calibration sample in `E2E_CALIBRATION_PCM_FILE` (at least one second and under five seconds for the manual-stop test), and the other person's turn in `E2E_OTHER_PCM_FILE`. Run `make e2e`. All three files must contain raw PCM16LE mono audio sampled at 16 kHz.

## Client structure

- `src/pages/` contains React Router pages and their CSS modules.
- `src/features/account/` handles the session, authenticated requests, and account preferences.
- `src/features/workspace/` loads contacts and meetings for the current account.
- `src/features/meetings/` defines the meeting model and maps API responses.
- `src/features/meeting-recording/` handles binary audio transport, session events, and recording controls.
- `src/platform/even-hub/` connects to the microphone, display, and SDK events.

## Build for Even Hub

```sh
pnpm run pack
```

This creates an `.ehpk` archive.

For Even Hub Local Testing with the Railway API, run this command from `client/`.

```sh
BACKEND_URL=https://api.bullshift.live pnpm dev --host 0.0.0.0 --port 5200
```

On the phone, open the development server by scanning its Even Hub QR code. The client sends HTTP and WebSocket requests to the host that served the page. Vite forwards `/api/*`, including `/api/meetings/:id/live`, without rewriting Origin, Referer, or cookie attributes. To test built files the same way, run `pnpm exec vite build --mode evenhub-local` followed by `BACKEND_URL=https://api.bullshift.live pnpm exec vite preview --host 0.0.0.0 --port 5200`.

For Private or Beta Testing, build in production mode with `VITE_BACKEND_ORIGIN=https://api.bullshift.live` and include the API in the release manifest's network permissions. Installed packages request the API without cookies from the loopback WebView. The backend accepts that origin for the one-time sign-in code exchange and supported Bearer-authenticated routes.

To open a development server on physical glasses, run `pnpm exec evenhub qr --url http://<your-LAN-IP>:5173` and scan the QR code in the Even Hub Companion on the same network. Use the port on which you started the server.

## Set up integrations

Open **Settings → Integrations** in the browser or Companion. You can connect and disconnect a personal Telegram account, Google Calendar, and multiple GBrain sources. When building the glasses package, set `VITE_WORKSPACE_WEB_URL` to a web workspace URL the phone can reach. The link to the system browser preserves the selected meeting. The app shows the one-time sign-in code separately.

### Google

1. In Google Cloud, enable Google Calendar API, Google Drive API, and Google Picker API. Create a **Web application** OAuth client. For local development, add `http://localhost:5173` to **Authorized JavaScript origins**. Add the exact `GOOGLE_REDIRECT_URI` to **Authorized redirect URIs**. Use an HTTPS address reachable from the phone for mobile access.
2. In `../backend/.env`, set `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_REDIRECT_URI`, and a persistent `GOOGLE_TOKEN_ENCRYPTION_KEY`. Generate a new 32-byte key with `openssl rand -base64 32`. For Picker, set `GOOGLE_PICKER_APP_ID` to the project number and `GOOGLE_PICKER_API_KEY` to the browser API key. Restrict the key to the required APIs and websites, including the client origin and `https://docs.google.com/*`. [Google Picker setup](https://developers.google.com/workspace/drive/picker/guides/web-picker-sample)
3. Apply the configuration with `make up` from the client directory. Sign in with Google or link a Google account in Integrations, then connect Calendar. With an external app in Testing, add the account as a test user. Calendar refresh tokens issued in that mode last seven days. [Google OAuth token expiration](https://developers.google.com/identity/protocols/oauth2#expiration)
4. Enable automatic Calendar import. The backend checks the primary calendar about once a minute, including while the client is closed. The first import looks ahead 90 days. Timed events qualify if they have either an invitee or a Google Meet link. Each event produces one draft. A reschedule is applied automatically if the local time was left untouched. The meeting card displays cancellations and time conflicts. Turning off import keeps existing drafts.
5. After linking Google, choose **From Google Drive** in the meeting materials and pick a document. In the browser, you can select documents while creating a meeting and import them when saving the draft. In Companion, open the saved meeting in the system browser. Local file uploads are available independently of Google. Drive import supports Google Docs, TXT, Markdown, PDF, and DOCX. Add multiple documents one at a time. The file picker token is used only for import.

### Telegram

In `../backend/.env`, set `TELEGRAM_API_ID`, `TELEGRAM_API_HASH`, and a persistent `TELEGRAM_SESSION_ENCRYPTION_KEY`. Restart Compose with the updated configuration. In Integrations, enter your phone number, Telegram code, and two-step verification password if enabled. Select the chats the app can use and save the selection. You can accept or dismiss meeting suggestions. The server stores the session encrypted. Disconnecting stops chat access.

For GBrain, follow the instructions above and preserve the encryption key when updating the backend container. If a provider revokes permission, reconnect the relevant source in Integrations.

### Quiet speech detection during recording

Set `VITE_SILERO_VAD=1` for the client service to try Silero VAD. For production web builds, pass it as a build argument to `Dockerfile`. For Even Hub, set it when running `pnpm build`. In development, `Dockerfile.dev` supplies the value to Vite at startup. The client bundles the model and WebAssembly and runs them in a Web Worker. If loading fails, it falls back to level-based detection. After detecting speech, the client gradually boosts quiet voices based on the background level and available headroom. Set `VITE_SILERO_GAIN=0` to compare with the original levels. The reference mic recording and calibration recording retain the original levels.

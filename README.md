# Bullshift

**A meeting copilot for Even G2 smart glasses**

For founders, sales teams, and anyone leading a high-stakes conversation. The next question, the supporting document, and the last agreement often live in different apps. Bullshift brings that context into a meeting brief, puts short prompts in the wearer’s line of sight, and turns the conversation into a report they can review.

**Heads Up · AI Assistants & Work** · Even Hub Simulator or Even G2. [Hackathon page](https://dorahacks.io/hackathon/even-realities/detail) · [Product site](https://bullshift.live/) · [Pitch deck](https://bullshift.live/thequietlens/)

<p align="center">
  <img src="client/src/pages/LandingPage/assets/lens-view.webp" width="760" alt="First-person view across a conference table during a business meeting">
</p>

## How it works

| Before the meeting | In the conversation | After the meeting |
| --- | --- | --- |
| Import a Google Calendar event or create a meeting. Add goals and select relevant material. Bullshift prepares questions, arguments, and objections with source references. | Start recording on G2 or in the simulator. Request a short hint or save a moment with the glasses controls. The browser follows the transcript and shows the sources behind hints. | Review the draft report, correct it, and confirm the agreements. Look up commitments in the contact’s history or ask Memory a question and inspect its sources. |

### Track integrations

| Service | What it does in Bullshift |
| --- | --- |
| **Google Calendar** | Imports upcoming events and creates meeting drafts. |
| **Gmail** | Shows inbox alerts on the glasses and drafts threaded replies for the wearer to review and send. The mailbox can also be enabled as a source for workspace search. |
| **Notion** | Imports pages shared with the integration. The user can attach selected pages to a meeting and open citations back to the source. |
| **Even Hub** | Connects the G2 microphone, display, and touch gestures. The same app runs in the desktop simulator. |
| **Telegram** | Adds context from selected chats, surfaces meeting suggestions for review, and lets the wearer read and reply to messages on G2. |
| **Google Drive, GBrain, OpenRouter** | Drive and GBrain provide additional context. OpenRouter powers language generation and is the default speech-to-text backend in the local setup. |

## Simulator walkthrough

A **2:45** recording can follow one renewal meeting. Use fictional names and a test document such as `Renewal terms.md` with a delivery date and a constraint on scope changes.

| Time | What to show |
| --- | --- |
| **0:00–0:20** | Open an upcoming meeting imported from Calendar. Show the goal and the attached renewal terms. A manually created meeting works with the local setup below. |
| **0:20–0:50** | Generate the brief and open a citation next to a suggested question. |
| **0:50–1:50** | Start the meeting in the simulator or on G2. Bring up the lens view, speak a sample line about the deadline, and request a hint. Show the brief prompt on the lens and its supporting context in the browser. |
| **1:50–2:45** | End the meeting, review the draft, confirm an agreement, and show where it appears in the contact’s history. |

## Run locally

You need **Node.js 22.14+**, **pnpm 10.33.0**, **Docker with Compose**, and an **OpenRouter API key** for live transcription and generation. The simulator runs on a desktop with a microphone. You can use a local test account for this walkthrough.

### 1. Start the backend

```sh
git clone https://github.com/GramMastery/monorepo.git bullshift
cd bullshift
pnpm install --frozen-lockfile
cp -n backend/.env.example backend/.env
```

Set `OPENROUTER_API_KEY` in `backend/.env`. For the quickest setup keep `AUDIO_BACKEND=openrouter`. Keep the credentials and port in `DATABASE_URL` consistent with the local PostgreSQL settings.

```sh
pnpm --dir backend run build
pnpm --dir backend run dev:local
```

This starts PostgreSQL with pgvector, applies migrations, and launches the API on port 8000.

### 2. Open the workspace and create a test account

Run the web client in a second terminal from the repository root.

```sh
pnpm dev:client --host 127.0.0.1 --strictPort
```

In another terminal, generate a local access token.

```sh
pnpm --dir backend exec node --env-file=.env scripts/dev-account.cjs
```

Open the [local workspace](http://127.0.0.1:5173) and choose **Use a sign-in code or access token → Account access token**. Paste the token privately. Create a meeting for today, add a goal, and choose **Prepare me**. In **Settings → Assistant language**, choose English or Russian for generated briefings, hints, and reports.

### 3. Run the Even Hub Simulator

```sh
pnpm --dir client run simulate
```

In the web workspace, open **Settings → Get a sign-in code** and use the code in the simulator to sign in to the same account. Select the meeting, start recording, and use **Request hint** from the glasses menu. In the browser, open **Open voice meeting** to see the transcript and hints alongside the simulator.

For physical G2 testing, run the client with `--host 0.0.0.0`, connect the phone to the same network, and generate a QR code using the computer’s LAN address. Scan it from the Even Realities app in Developer Mode. [Even Hub quickstart](https://hub.evenrealities.com/docs/get-started/quickstart)

```sh
pnpm --dir client exec evenhub qr --url http://YOUR_LAN_IP:5173
```

### Connect real services

Google Calendar, Gmail, Drive, and Notion need OAuth credentials for your environment. Telegram requires app credentials and a session encryption key. Configure providers on the backend, then authorize them in **Settings → Integrations**. The instructions cover callbacks, permissions, and test accounts. [Google and Telegram setup](client/README.md#подключение-интеграций) · [Gmail setup](backend/README.md#gmail-on-glasses) · [Notion setup](backend/README.md#notion-shared-pages)

## Build and verify

```sh
pnpm build
pnpm lint
pnpm --dir client run test
```

To run the browser smoke scenarios without real provider credentials, install Chromium and use the isolated Compose test setup. It runs Vite, NestJS, and PostgreSQL with deterministic model and transcription responses.

```sh
pnpm --dir client exec playwright install chromium
make -C client e2e-local
```

To build an optional **`.ehpk`** package, set `VITE_BACKEND_ORIGIN` to the HTTPS URL of your backend, add that host to the network allowlist in the app manifest, and configure the backend CORS origins for your client. Run the build from the repository root. [App manifest](client/app.json)

```sh
VITE_BACKEND_ORIGIN=https://api.example.com pnpm --dir client run pack
```

## What we brought into the hackathon

**Starting components disclosed for the November 23 cutoff.** We started from a standalone browser audio prototype that connected microphone audio to Whisper and OpenRouter, and a minimal Even Hub starter that displayed a single line of text. The earliest source commits available for both are dated November 23. We list both starting components separately from the hackathon work.

**Built during the hackathon.** Bullshift’s meeting workflow, workspace accounts and history, the G2 meeting controls and live prompts, source-backed briefs and reports, and the Calendar, Gmail, Notion, and Telegram integrations were added on top of those starting components.

## Privacy and data

Recording starts with an action from the wearer. Transcript retention is configurable. Integrations use the account and sources the user authorizes, and message replies require confirmation before sending. Use a dedicated demo account and synthetic or consented content for recordings. Store provider credentials in the ignored `backend/.env` file. [Privacy policy](https://bullshift.live/privacy)

## Repository layout

| Path | Role |
| --- | --- |
| [`client/`](client/) | React and Vite workspace, Even Hub app, simulator launcher, and browser tests. |
| [`backend/`](backend/) | NestJS API, meeting workers, speech and model integrations, and PostgreSQL migrations. |
| [`pnpm-workspace.yaml`](pnpm-workspace.yaml) | Shared workspace and lockfile. Package-level lockfiles support the standalone Docker builds. |

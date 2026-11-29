# Bullshift

**A meeting copilot for Even Realities G2**

A buyer asks whether you can move the delivery date. The answer depends on a note in Notion, the last email, and a promise you made on the previous call. Bullshift helps founders, sales teams, and anyone leading a consequential meeting find that context, decide what to ask next, and keep track of what was agreed.

**Heads Up · Even Realities × TVM Ventures × Daos Hub · Track 04 · AI Assistants & Work**

[On the lens](#on-the-lens) · [Architecture](#architecture) · [Verification](#verification) · [Quickstart](#quickstart) · [Live workspace](https://bullshift.live/) · [Pitch deck](https://bullshift.live/thequietlens/)

## On the lens

![Even Hub Simulator displaying a live reminder to confirm who owns the Friday handoff](docs/media/bullshift-lens.png)

*Live hint captured in the Even Hub Simulator at 576 × 288 using a synthetic meeting and a test response.*

The wearer starts recording from the Even Hub app. During the conversation, the lens shows a short prompt. The companion browser shows the transcript and the sources cited by a hint. A swipe opens the meeting actions so the wearer can request another hint or save a moment without leaving the recording.

The same meeting can be opened in the Even Hub Simulator. The walkthrough below uses a fictional renewal discussion.

| Time | What to show |
| --- | --- |
| **0:00–0:25** | Open today’s meeting from Google Calendar or create one manually. Add a goal and a document with the proposed terms. |
| **0:25–0:55** | Generate a brief and open a citation behind one of the suggested questions. |
| **0:55–1:55** | Start recording in the simulator or on G2. Say a line about the delivery date, request a hint, and show the transcript and supporting material in the browser. |
| **1:55–2:45** | End the meeting, review the draft report, confirm an agreement, and find it again in the contact’s history. |

## From a brief to a decision

| Before the meeting | During the meeting | After the meeting |
| --- | --- | --- |
| Import a calendar event, set goals, and attach relevant material. The brief suggests questions, arguments, and possible objections with citations. | Record through Even Hub. Ask for a hint, save a moment, or follow the live transcript in the browser. | Edit and confirm the report. Review agreements in the contact’s history, draft a follow-up, or ask Memory a question and open the cited source. |

### Integrations

**Google Calendar, Gmail, and Notion are the core integrations for AI Assistants & Work.**

| Service | What the wearer can do |
| --- | --- |
| Google Calendar | Bring an upcoming event into Bullshift and prepare a brief. |
| Gmail | Read alerts and messages on G2, review threaded reply drafts, and confirm sending. Optionally add mailbox content to workspace search. |
| Notion | Import shared pages, attach them to a meeting, and open citations back to the original page. |
| Telegram | Choose which chats provide context, review meeting suggestions, and read or reply to messages from G2. |
| Google Drive and GBrain | Bring additional documents and connected knowledge sources into the brief. |

## Architecture

The lens and the browser share a NestJS backend. PostgreSQL stores meetings, reports, and the live event history. Live audio moves through WebSocket packets. The server can replay events on reconnect so the browser and the lens can catch up.

```mermaid
sequenceDiagram
    actor Wearer
    participant Lens as Even G2 or Simulator
    participant API as Bullshift API
    participant DB as PostgreSQL
    participant Model as Speech and language services
    participant Web as Browser workspace

    Wearer->>Lens: Start a meeting recording
    Lens->>API: Send audio packet with request ID
    API->>DB: Save the packet for processing
    API-->>Lens: Acknowledge the packet
    API->>Model: Transcribe speech and generate a brief hint
    API->>DB: Save transcript and hint events
    API-->>Lens: Show the hint
    API-->>Web: Show transcript, hint, and citations
    Web->>API: Reconnect from last received event
    API-->>Web: Replay missed events
    Wearer->>Web: Review and confirm the report
```

- **Speech.** The basic setup sends audio to OpenRouter. With `LIVE_ELEVENLABS_STT_ENABLED=true` and a server-side `ELEVENLABS_API_KEY`, meeting audio tries Scribe v3 Live first, with ElevenLabs batch and the configured audio backend as fallbacks. [Speech configuration](backend/docs/backend-operations.md#прямое-распознавание-лайва-через-elevenlabs)
- **Generation.** OpenRouter produces briefings, hints, and reports with the sources permitted for the meeting. The profile’s **Assistant language** is independent of the conversation language. Quotes keep their original wording.
- **Workspace changes.** Account sessions receive change notifications so updates to meetings and reports can appear in another tab or the companion without a manual reload.

## Verification

The current refresh passed both package builds, the client lint check, 82 client unit tests, and 14 browser scenarios. The browser checks covered lens controls, cross-session synchronization, and the prerendered public pages. The Even Hub CLI generated a local `.ehpk` from the build.

The backend passed 56 focused checks covering the profile language, audio routing and fallback, calibration, and account-scoped workspace events. One optional speaker test requires local ONNX weights and FFmpeg with flite.

| Check | How to reproduce |
| --- | --- |
| Build both packages | `pnpm build` |
| Check the static website and prerender the public pages | `pnpm --dir client run build:web` |
| Lint and run client unit tests | `pnpm lint` and `pnpm --dir client run test` |
| Exercise the browser, API, recording flow, and reports with a local provider fixture | `pnpm --dir client exec playwright install chromium`, then `make -C client e2e-local` |
| Check the public API | `curl --fail https://api.bullshift.live/api/health` |

The Compose test setup uses a disposable PostgreSQL database and deterministic speech and model responses. For backend tests with a local database, see the operating notes. [Backend operations](backend/docs/backend-operations.md)

## Quickstart

You need **Node.js 22.14+**, **pnpm 10.33.0**, **Docker with Compose**, and an **OpenRouter API key** for transcription and generated content.

### 1. Start the backend

```sh
git clone https://github.com/bullshift-live/monorepo.git bullshift
cd bullshift
pnpm install --frozen-lockfile
cp -n backend/.env.example backend/.env
```

Set `OPENROUTER_API_KEY` in `backend/.env` and keep `AUDIO_BACKEND=openrouter` for the basic setup. Set a local PostgreSQL password and use matching credentials in `DATABASE_URL`.

```sh
pnpm --dir backend run build
pnpm --dir backend run dev:local
```

The local launcher starts PostgreSQL with pgvector, applies migrations, and runs the API on port 8000.

### 2. Open a workspace

Start the client in a second terminal from the repository root.

```sh
pnpm dev:client --host 127.0.0.1 --strictPort
```

In another terminal, create an account in the local database.

```sh
pnpm --dir backend exec node --env-file=.env scripts/dev-account.cjs
```

Open the [local workspace](http://127.0.0.1:5173). Choose **Use a sign-in code or access token → Account access token** and paste the token privately. Create a meeting for today and choose **Prepare me**. You can set the output language in **Settings → Assistant language**.

### 3. Open the simulator or G2

```sh
pnpm --dir client run simulate
```

Get a code in **Settings → Get a sign-in code** and use it in the simulator to open the same account. Select today’s meeting and start recording. Use **Request hint** on the lens and **Open voice meeting** in the browser.

For physical G2 testing, start the client with `--host 0.0.0.0`, connect the phone to the same network, and scan the QR code in the Even Realities app in Developer Mode. [Even Hub quickstart](https://hub.evenrealities.com/docs/get-started/quickstart)

```sh
pnpm --dir client exec evenhub qr --url http://YOUR_LAN_IP:5173
```

### Connect real services

Configure provider credentials on the backend, then authorize only the accounts or sources needed in **Settings → Integrations**. [Google and Telegram setup](client/README.md#подключение-интеграций) · [Gmail setup](backend/README.md#gmail-on-glasses) · [Notion setup](backend/README.md#notion-shared-pages)

### Build an Even Hub package

For a packaged build, point the client at your HTTPS API, allow that host in the app manifest, and configure the backend to accept requests from your client. [Even Hub manifest](client/app.json)

```sh
VITE_BACKEND_ORIGIN=https://api.example.com pnpm --dir client run pack
```

## Repository map

| Path | What it contains |
| --- | --- |
| [`client/`](client/) | React workspace, Even Hub SDK adapter, simulator launcher, static public pages, and browser tests. |
| [`backend/`](backend/) | NestJS API, WebSocket delivery, speech and model integrations, meeting workers, and PostgreSQL migrations. |
| [`pnpm-workspace.yaml`](pnpm-workspace.yaml) | Package list and install settings for a shared pnpm lockfile. |

The monorepo tracks the upstream `main` snapshots for the backend at `35b9281` and the client at `286ed4a`. It also carries the shared workspace configuration and the profile-level Assistant language setting.

## Build-week disclosure

| Starting component | What it provided | What we built on top |
| --- | --- | --- |
| Browser audio prototype | A microphone-to-Whisper-to-OpenRouter pipeline. | Meeting sessions, G2 recording, source-backed hints, reviewable reports, and synchronized workspace history. |
| Minimal Even Hub starter | A single line of text on the G2 display. | The lens workflow for meetings, gestures, controls, briefs, and notifications. |

The earliest available source commits for both starting components are dated November 23. We disclose them separately from the Bullshift application and its integrations built during the hackathon.

## Privacy

Recording begins when the wearer starts it. Transcript retention is configurable, integrations use sources the user authorizes, and sending a reply requires confirmation. Use a demo account and synthetic or consented content when recording a walkthrough. Store provider credentials in the ignored `backend/.env` file. [Privacy policy](https://bullshift.live/privacy)

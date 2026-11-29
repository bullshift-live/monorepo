<p align="center">
  <img src="client/public/icon-192.png" alt="Bullshift logo" width="72">
</p>

<h1 align="center">Bullshift</h1>

<p align="center"><strong>A meeting copilot for Even Realities G2</strong></p>

<p align="center">
  Prepare from connected sources, get short hints during the conversation, and review what was agreed.
</p>

<p align="center">
  <a href="https://bullshift.live/"><strong>Open Bullshift</strong></a>
  · <a href="https://bullshift.live/thequietlens/">Pitch deck</a>
  · <a href="#quickstart">Run locally</a>
</p>

<p align="center"><sub>Heads Up Hackathon · Track 04 · AI Assistants &amp; Work</sub></p>

## One meeting, two views

A buyer asks to move delivery to Friday. The delivery plan says someone needs to own the handoff. Bullshift puts the question you need to ask on your G2 lens and keeps the evidence in the workspace.

<p align="center"><strong>On the lens</strong></p>

<p align="center">
  <a href="docs/media/bullshift-lens.png">
    <img src="docs/media/bullshift-lens.png" alt="Even G2 lens showing the hint Confirm who owns the Friday handoff" width="576">
  </a>
</p>

<p align="center"><strong>In the browser</strong></p>

<p align="center">
  <a href="docs/media/bullshift-companion.png">
    <img src="docs/media/bullshift-companion.png" alt="Bullshift workspace showing the Friday handoff hint, its delivery plan citation, and the live transcript" width="856">
  </a>
</p>

<p align="center"><sub>Even Hub Simulator and the browser workspace, shown with a fictional meeting and test responses.</sub></p>

## From prep to follow-up

Bullshift is for founders and sales teams who lead negotiations and need to recall details from emails, documents, and previous meetings.

- **Before.** Add a goal and relevant material to get a brief with questions and citations.
- **During.** Start recording from Even Hub. Request a hint with a gesture or save a moment to revisit.
- **After.** Review the report, confirm agreements, and draft a follow-up. Find decisions again in the contact’s history.

The core integrations for Track 04 are **Google Calendar** for meetings, **Gmail** for messages and reply drafts, and **Notion** for source material. Selected **Telegram** chats, **Google Drive**, and **GBrain** can provide additional context.

Recording starts when you choose to start it. Transcript retention is configurable, and sending a reply requires confirmation. [Privacy policy](https://bullshift.live/privacy)

## Quickstart

Open the [live workspace](https://bullshift.live/) or run the client and API locally. The same meeting can be opened in the browser and in Even Hub Simulator.

<details>
<summary>Run the workspace and simulator locally</summary>

Requires Node.js 22.14+, pnpm 10.33.0, Docker Compose, and an OpenRouter API key.

```sh
git clone https://github.com/bullshift-live/monorepo.git bullshift
cd bullshift
pnpm install --frozen-lockfile
test -f backend/.env || cp backend/.env.example backend/.env
```

Set `OPENROUTER_API_KEY` in the ignored `backend/.env` file and configure [Google sign-in](client/README.md#google). Then start the workspace.

```sh
make -C client up
```

Open [localhost:5173](http://localhost:5173), sign in, and create a meeting. Start the simulator in a second terminal.

```sh
pnpm --dir client run simulate
```

In the browser, go to **Settings → Get a sign-in code**. Enter that code in the simulator and open the same meeting. For a local test run without provider credentials, see the [fixture setup](client/README.md#verification).

</details>

## Under the hood

The React client uses the Even Hub SDK for lens rendering, gestures, and audio. A shared NestJS API streams meeting events to the browser and G2 and replays missed events after reconnects. PostgreSQL stores meeting and report history. OpenRouter and ElevenLabs provide model and speech services.

[Client and Even Hub setup](client/README.md) · [Backend and integrations](backend/README.md) · [API reference](backend/docs/client-api.md)

## Hackathon disclosure

**Before November 23.** The starting point was a browser audio prototype that passed microphone input through Whisper to OpenRouter, and a minimal Even Hub starter that displayed a line of text. The earliest available Git history for both starts on November 23.

**Built during Heads Up.** Meeting preparation with citations, live recording and hints on G2, reviewable reports and contact history, and the Google Calendar, Gmail, and Notion integrations.

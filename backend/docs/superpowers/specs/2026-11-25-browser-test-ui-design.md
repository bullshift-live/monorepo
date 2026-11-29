---
name: browser-test-ui
description: Browser-based testing interface for backend API without Telegram/Google; bearer token auth, meetings CRUD, live sessions, briefing, reports
metadata:
  type: project
---

# Browser Testing Interface for Voice Backend

## Goal

Enable testing the full voice backend flow (meetings, live sessions, reports) through a browser UI without requiring Telegram Mini App or Google OAuth. Users authenticate with a bearer token (`usr_...`), manage meetings, and test live sessions with microphone capture.

## Scope & Constraints

- **Testable flows**: create/edit/delete meetings, run live sessions with mic, generate briefing, end meeting, view/edit/confirm report
- **No auth flow**: token passed as input, stored in `localStorage` for session persistence
- **No personas/history**: focus on core meeting lifecycle; people management deferred
- **No materials/RAG**: file upload, link fetching handled separately; RAG available via API but UI shows results only
- **No Google Calendar**: integration available but not surfaced in UI; calendar data would need OAuth which requires provider setup
- **HTTP only**: no HTTPS requirement for local testing; production VM uses HTTPS/WSS already

## Architecture

**Single-page app** in `public/index.html` + `public/app.js` with three zones:

1. **Auth Panel** — token input/validation/logout
2. **Meetings Navigator** — list, create, delete, select active meeting
3. **Working Area** — meeting details, live session, briefing, report

**State management**: in-memory JavaScript object; persistence via `localStorage` for token only.

**All API calls**: include `Authorization: Bearer <token>` header.

## Data & API Contracts

### Meeting (from `src/meetings/meetings.service.ts`)

**Create/Update body:**
```json
{
  "title": "string (1–200 chars)",
  "type": "negotiation|technical_debate|job_interview|introduction (default: negotiation)",
  "person_id": "uuid | null (optional person this meeting is about)",
  "goals": [
    { "text": "string (1–1000 chars)" }
  ],
  "user_role": "string (0–200 chars, default: empty)",
  "instructions": "string (0–10000 chars, default: empty)",
  "scheduled_at": "ISO datetime with timezone | null (optional)",
  "language": "ru | en (default: from preferences)",
  "hint_frequency": "rare | normal | on_demand (default: from preferences)",
  "hint_types": ["fact_check", "question", "goal", "tactic", "progress"] (default: all),
  "retain_transcript": "boolean (default: true)"
}
```

**GET /api/meetings response:**
```json
[
  {
    "id": "uuid", "title": "string", "type": "string",
    "person_id": "uuid | null", "goals": [{
      "id": "uuid", "text": "string", "status": "open | in_progress | achieved"
    }],
    "user_role": "string", "instructions": "string",
    "scheduled_at": "ISO datetime | null", "language": "ru | en",
    "hint_frequency": "rare | normal | on_demand",
    "hint_types": ["string"],
    "retain_transcript": "boolean",
    "status": "draft | ending | ended",
    "created_at": "ISO datetime", "updated_at": "ISO datetime"
  }
]
```

### Live Session WebSocket (`/api/meetings/:meetingId/live`)

**Initial auth:**
```json
{ "type": "session.start", "access_token": "usr_..." }
```

**Server response:**
```json
{
  "type": "session.ready",
  "session_id": "uuid",
  "connection_id": "uuid",
  "status": "open",
  "expires_at": "ISO datetime"
}
```

**Audio pkt (after `session.resumed`):**
- Binary: Protocol version 1, UUID (16 bytes), seq (uint16 BE), PCM s16le mono 16kHz
- Or JSON: `{ "type": "input_audio_buffer.append", "request_id": "...", "seq": 0, "sample_rate": 16000, "audio": "<base64>" }`

**Transcript event:**
```json
{
  "type": "transcript.final",
  "event_id": 1,
  "request_id": "...",
  "transcript": "User utterance",
  "speaker": "owner | unknown"
}
```

**Hint/response:**
```json
{
  "type": "response",
  "event_id": 2,
  "request_id": "...",
  "hint_text": "Suggested response",
  "hint_status": "proactive | on_demand",
  "hint_category": "fact_check | question | goal | tactic | progress"
}
```

**Calibration (POST `/api/meetings/:meetingId/live-sessions/:sessionId/speaker-calibration`):**
```json
{ "reference_speaker": "owner | person", "sample_audio": "<base64 PCM>" }
```

### Briefing (`/api/meetings/:id/briefing`)

**Prepare response (HTTP 202):**
```json
{ "briefing_id": "uuid", "status": "queued | processing | ready | failed" }
```

**Get response:**
```json
{
  "meeting_id": "uuid",
  "briefing_id": "uuid",
  "status": "not_started | queued | processing | ready | failed",
  "updated_at": "ISO datetime",
  "briefing": {
    "key_arguments": ["string"],
    "expected_objections": ["string"],
    "questions": ["string"],
    "red_lines": ["string"]
  }
}
```

### Report (`/api/meetings/:id/report`)

**End response (HTTP 202):**
```json
{ "report_id": "uuid", "report_status": "queued | processing" }
```

**Get response:**
```json
{
  "meeting_id": "uuid",
  "meeting_status": "draft | ending | ended",
  "report_id": "uuid | null",
  "report_status": "not_started | queued | processing | ready | failed",
  "updated_at": "ISO datetime",
  "report": {
    "summary": "string",
    "commitments": [{"who": "string", "what": "string", "due_date": "ISO date | null"}],
    "disputed_points": ["string"],
    "goal_statuses": [{"goal_id": "uuid", "model_status": "open | in_progress | achieved", "manual_status": "open | in_progress | achieved | null"}],
    "follow_up_draft": "string"
  },
  "confirmed_at": "ISO datetime | null",
  "model_report": "report (if user edited)"
}
```

## UI Layout & Components

```
┌──────────────────────────────────────────────────────┐
│ [Token: paste here] [Logged in: Name] [Logout]      │ ← Auth Panel
├─────────────────────┬────────────────────────────────┤
│ 📅 Meetings         │ Selected: "Negotiation"       │
│ ☐ Negotiation 14:00 │ Type: negotiation              │
│ ☑ Call (15:00)      │ Goals:                         │
│ [+ New] [🗑 Delete]  │ • Clarify deadlines            │
│                     │ [Edit] [Save]                │
├─────────────────────┤                              │
│ Briefing Status:    │ Live Session:                 │
│ ☐ Not started      │ [🎤 Start Recording] [Stop]  │
│ [Prepare]          │ Mic: [indicator]              │
│ [View]             │                              │
│                     │ Transcript Log:              │
│ Report Status:      │ >> User: Hello                 │
│ ☐ Not started       │ << Hint: Clarify...            │
│ [End Meeting]       │ >> Other: I'm listening        │
│ [View]             │                              │
│ [Follow-up Draft]  │ Calibration:                 │
│                     │ [Owner voice] [Other voice]  │
│                     │ Speaker: owner/unknown       │
└─────────────────────┴────────────────────────────────┘
```

**Detailed components:**

| Component | Function | Actions |
|-----------|----------|---------|
| **Auth Panel** | Input token; display logged-in user; logout | POST /api/me; localStorage.setItem |
| **Meetings List** | Show all meetings; select active; date filter | GET /api/meetings; DELETE /api/meetings/:id |
| **Meeting Form** | Edit title/goals/type/role/instructions; save changes | PATCH /api/meetings/:id |
| **Live Controls** | Record button; mic indicator; stop | WS /api/meetings/:id/live with audio frames |
| **Transcript Log** | Real-time display of transcript.final events; speaker label | Append to DOM on WS events |
| **Hint Display** | Show incoming response hints; timestamp; category | Update on response/hint WS events |
| **Calibration Buttons** | Record reference samples for owner/other speaker | POST speaker-calibration with audio |
| **Briefing Section** | Status badge; Prepare button; View modal | POST /api/meetings/:id/prepare; GET /api/meetings/:id/briefing (poll) |
| **Report Section** | Status badge; End Meeting button; View modal; Confirm button | POST /api/meetings/:id/end; GET /api/meetings/:id/report (poll); PATCH /api/meetings/:id/report |

## Data Flow

1. **Init**: Load token from `localStorage`; if present, POST `/api/me` to validate; display user name.
2. **List meetings**: GET `/api/meetings`; render list; filter by date if provided.
3. **Select meeting**: Populate form with meeting details; show briefing/report status.
4. **Edit meeting**: Form changes → PATCH `/api/meetings/:id` on Save.
5. **Start live**: WS connect to `/api/meetings/:meetingId/live` → send `session.start` → await `session.ready` → start mic recording.
6. **Mic recording**: Capture PCM frames from Web Audio API; encode to base64; send as JSON `input_audio_buffer.append` or binary; display `audio.accepted` confirmation.
7. **Incoming transcript**: WS `transcript.final` event → append to log with speaker label.
8. **Incoming hints**: WS `response` event → display category, text, timestamp.
9. **Briefing flow**: Click Prepare → POST /api/meetings/:id/prepare (202) → poll GET /api/meetings/:id/briefing until `status === "ready"` → display sections.
10. **Report flow**: Click End Meeting → POST /api/meetings/:id/end (202) → poll GET /api/meetings/:id/report until `status === "ready"` → display summary, commitments, goal statuses → user clicks Confirm → PATCH with `confirm: true`.

## Implementation Notes

- **Token storage**: `localStorage.setItem("voice_token", token)`; retrieve on page load.
- **WS recreation**: On mic stop or error, close WS and recreate on next mic start.
- **Polling intervals**: Briefing/Report polling every 2 seconds; stop when status is `ready` or `failed`.
- **Error display**: Show all API errors in red banner at top of relevant section.
- **Mic encoding**: Reuse existing `app.js` PCM16 resampling logic; pass `sample_rate: 16000` to backend.
- **Microphone permissions**: Browser will prompt on first request; handle deny gracefully.
- **Offline fallback**: If WS disconnects, store pending audio frames in memory and re-submit after reconnect with same `request_id`.

## Not Included (Deferred)

- Telegram Mini App auth flow
- Google OAuth & Calendar sync
- Person/history/memory index UI
- Material upload/RAG search UI
- Multi-device management
- Settings beyond token

## Success Criteria

- ✅ User can enter token and log in
- ✅ User can create/edit/delete meetings with valid goals/metadata
- ✅ User can start live session, record audio, see transcripts and hints in real-time
- ✅ User can calibrate speaker (owner vs. unknown)
- ✅ User can prepare briefing and view results
- ✅ User can end meeting, generate report, review and confirm
- ✅ All API calls include Bearer token; no unauthenticated leaks
- ✅ localStorage persists token across page reload; logout clears it
- ✅ Errors display clearly in UI without crashing app

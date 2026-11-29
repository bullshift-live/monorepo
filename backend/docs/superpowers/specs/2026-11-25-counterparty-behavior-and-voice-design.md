---
name: counterparty-behavior-and-voice
description: Backend-only design for counterparty behavior observations in reports, person notes in live hint context, and persistent per-person voice profiles (upload MP3/OGG, post-meeting labeling, auto-identification in later meetings)
metadata:
  type: project
---

# Counterparty Behavior Notes and Persistent Voice Profiles

## Goal

Make the assistant person-aware across meetings:

1. The final report suggests what the user could add to the counterparty's notes.
2. Those notes feed the live hint context, so hints already reflect a known person's behavior in the very first meeting.
3. A person's voice profile can be registered ahead of time by uploading an audio sample (MP3/OGG/WAV), or after a meeting by labeling a transcript turn.
4. In later meetings the assistant recognizes a returning counterparty's voice and attributes turns to that specific person, not just "other".

Backend only. No client/UI code is written here; the API exposes everything the client needs.

## Scope & Constraints

- **Backend only**: new/extended HTTP endpoints, DB schema, report pipeline, live hint context, speaker matching. No `public/` changes.
- **Person profiles are for counterparties**, not the user. The session owner stays identified by the existing session calibration.
- **Audio is deleted at meeting end** (`MeetingReportService.end()` and `AssistantService.finishSession()` both delete `assistant_audio_frames`). Therefore per-turn embeddings must be computed and stored **during** the meeting; post-meeting labeling uses stored embeddings, never raw audio.
- **Server-side decoding** of uploads (frontend is not ours): MP3/OGG/WAV are decoded to 16 kHz mono s16le PCM with `ffmpeg`. The Docker image is `node:22-alpine` and has no ffmpeg — it must be added.
- **No new vector index**: matching loads only the profiles of the meeting's participants, so a JSONB map on `Person` is sufficient and simpler than pgvector.

## Data Model

### Person.speakerProfiles (new column)

```
model Person {
  ...
  speakerProfiles Json @default("{}") @map("speaker_profiles")
}
```

Shape, keyed by model id so model upgrades never mix vectors:

```jsonc
{
  "redimnet2-b3-vox2-lm:<hash>": {
    "embedding": [/* normalized unit vector, length 192 */],
    "samples": 2,
    "updated_at": "2026-11-25T19:30:00.000Z"
  }
}
```

- `embedding` is always L2-normalized (unit length), matching `speaker-calibration.ts` invariants.
- Adding a new sample with an existing model entry averages and re-normalizes; `samples` increments.
- Storing a different model id adds a separate entry, leaving the old one intact.

### AssistantTurnEmbedding (new table)

Stores the embedding computed for each spoken turn, so relabeling works after audio is gone.

```
model AssistantTurnEmbedding {
  sessionId String @map("session_id") @db.Uuid
  requestId String @map("request_id")
  model     String
  embedding Json
  createdAt DateTime @default(now()) @map("created_at") @db.Timestamptz(6)
  session   AssistantSession @relation(fields: [sessionId], references: [id], onDelete: Cascade)
  @@id([sessionId, requestId])
  @@map("assistant_turn_embeddings")
}
```

- Keyed by `(sessionId, requestId)`, the same identity used for `assistant_requests` and `transcript.final`. Chosen over `event_id` because the event id is assigned after the row exists and is not known at embedding time.
- Relationship to a transcript event is via `assistant_events.payload->>'request_id'`.
- Deleted when the report is confirmed (after relabels are applied), and cascade-deleted with the session otherwise. These rows contain no audio.

## Report: Behavior Observations

### Generation

Extend `reportPrompt` (`src/meetings/meeting-report-content.ts`) with a new field:

```
counterparty_behavior_observations (string, up to 2000 characters)
```

Instruction (added to the prompt, user-facing content stays in the meeting language):

> In counterparty_behavior_observations describe the counterparty's (not the user's) behavior that is worth remembering for future conversations: communication style, recurring concerns, decision signals, tactical patterns, topics to avoid. Only what the transcript supports. Do not repeat the user-focused performance_review.

`performance_review` stays user-focused; the two fields do not overlap.

### Parsing

In `parseReport()` return:

```ts
counterparty_behavior_observations:
  parsed.counterparty_behavior_observations === undefined
    ? ""
    : readText(parsed.counterparty_behavior_observations, 2000, true),
```

The empty-transcript fallback report JSON in `meeting-report.service.ts` gains `counterparty_behavior_observations: ""`.

### Editing

Add `"counterparty_behavior_observations"` to `EDITABLE_FIELDS` in `meeting-report-review.ts` and validate with `reviewText(value, field, 2000, 0)` (empty allowed).

### Persisting to the person's notes

On report confirm, optionally append the observations to `Person.notes`.

- Request: `PATCH /api/meetings/:id/report` body may include `append_behavior_notes_to_person: boolean` (in addition to `confirm: true`).
- Validation: boolean; only honored when `confirm` is true.
- Effect (inside the existing confirming transaction in `MeetingReportService.review()`): if `true` and the meeting has a `personId`, append `report.counterparty_behavior_observations` to that person's `notes`:
  - Skip if the observation text is empty/whitespace.
  - Separator between blocks: `"\n\n"`.
  - Result truncated to the existing 10000-char limit (append, then cut from the end).
  - Update `people.updated_at`.
- Idempotency: appending happens once per confirm transition (the confirm branch already guards repeated confirms when nothing was edited). Do not append on re-confirm without edits.

## Person Notes in Live Hint Context

Today the live hint prompt (`src/assistant/assistant.service.ts`, `meetingContext`) carries only meeting goals/instructions and `person_memory` retrieval. `Person.notes` is not included.

Change:

- Expand the meeting lookup to include the primary person's notes:

```sql
SELECT m.user_id, m.person_id, m.title, m.type, m.goals, m.user_role,
       m.instructions, m.language, m.hint_frequency, m.hint_types, p.notes AS person_notes
FROM meetings m LEFT JOIN people p ON p.id = m.person_id
WHERE m.id = $1::uuid
```

- Add to `meetingContext` when `person_notes` is a non-empty string:

```ts
counterparty_notes: person_notes.slice(0, 2000)
```

- Notes are data, not instructions: the hint system prompt already wraps meeting context as JSON and the transport keeps user content as data; no new injection surface beyond slicing.

## Voice Profile Upload (MP3 / OGG / WAV)

### Endpoint

`POST /api/people/:id/speaker-profile` (multipart, field `file`)

- Accepts `audio/mpeg`, `audio/ogg` (`audio/opus`), `audio/wav`.
- Max upload 10 MB; decoded audio must contain 1–5 s of usable speech (reuse silence/clipping logic from `speaker-calibration.ts`).
- Requires the people feature to expose a multipart route; reuse the existing upload plumbing pattern from `meeting-materials.controller.ts`.
- Applies the existing per-user rate limiting pattern used by other mutating endpoints.

`DELETE /api/people/:id/speaker-profile` clears the current model's entry (and is the natural way to redo a bad sample).

### Decoding

New helper (e.g. `src/people/audio-decode.ts`):

- `spawn("ffmpeg", ["-hide_banner","-loglevel","error","-i","pipe:0","-f","s16le","-ac","1","-ar","16000","-"], { stdio: ["pipe","pipe","pipe"] })`
- Write the uploaded buffer to stdin, collect stdout PCM, enforce a hard time limit (e.g. 15 s) and output-size cap (e.g. 30 s of audio).
- No shell (`spawn`, arg array) — no command injection surface.
- On non-zero exit / empty output → `400` "Could not decode audio".

Docker: add `RUN apk add --no-cache ffmpeg` in the `development` stage of the Dockerfile (inherited by `production`).

### Extraction and storage

- Decoded PCM (16 kHz mono) → choose a 1–5 s speech window (reuse `speechSample`).
- `SpeakerEmbeddingService.extract` → normalize → upsert into `Person.speakerProfiles[model]` (average if present).
- Response: `{ model, samples, updated_at }`.

## Per-Turn Embedding During Meetings

### Compute

Extend `SpeakerAttributionService` with an analysis entry point that always produces the turn embedding and matches against the owner plus known person profiles:

```ts
type SpeakerMatch = { label: SpeakerLabel; personId: string | null; embedding: number[] };

async analyze(
  audio: string, sampleRate: number,
  ownerProfile: unknown,
  people: Array<{ id: string; profile: SpeakerCalibration }>,
  signal?: AbortSignal,
): Promise<SpeakerMatch>
```

Rules (one embedding per representative sample, consistent vote as today):

1. Compare to `ownerProfile` (session calibration). If `score >= OWNER_THRESHOLD` (0.65) → `{ label: "user", personId: null }`.
2. Else compare to each person profile of the **same model**. Best cosine `>= PERSON_THRESHOLD` (0.6) → `{ label: "other", personId: <id> }`.
3. Else keep the existing `other`/`unknown` split by `OTHER_THRESHOLD` (0.3), `personId: null`.

`embedding` returned is the normalized vector actually used (first representative sample) so it can be persisted for later relabeling.

### Wire into `transcriptFor()`

- Load the session owner profile (unchanged) and the meeting participants' person profiles of the current model.
- Call `analyze(...)` in parallel with STT (as `identify()` is today), honoring the same inference budget.
- Persist the embedding into `assistant_turn_embeddings` in the **same transaction** that inserts `transcript.final`.
- `transcript.final` payload gains `identified_person_id?: string` when a person matched.

Participants are collected from `meeting_participants` (primary `meeting.personId` plus `additionalParticipants`); only persons that have a profile for the current model are passed to `analyze`.

## Manual Speaker Labeling (Post-Meeting)

### Read model

`GET /api/meetings/:id/report` (and the report view returned by review/retry) gains:

```jsonc
"speaker_turns": [
  { "event_id": 123, "transcript": "…", "speaker": "other", "person_id": "…" | null, "person_name": "…" | null }
]
```

- Derived from the meeting's `transcript.final` events (speaker != unknown) joined with any stored label.
- Ordered by `event_id`.
- Lets the client render a per-turn person dropdown without extra endpoints.

Also expose the selectable participants:

```jsonc
"participants": [ { "id": "…", "name": "…", "has_voice_profile": true } ]
```

### Write

`PATCH /api/meetings/:id/report` body may include:

```jsonc
"speaker_relabels": [ { "event_id": 123, "person_id": "uuid" | null } ]
```

Validation:

- `event_id`: must be a `transcript.final` in this meeting, with a stored `AssistantTurnEmbedding` for its `(session, request)`, and `speaker != "unknown"`.
- `person_id`: `null` clears a label; otherwise must be an existing person of the user that is a participant of this meeting.
- At most 200 entries.

Effect:

- For `person_id` non-null: upsert that turn's stored embedding into `Person.speakerProfiles[model]` (average, increment `samples`).
- `person_id: null`: record the turn as explicitly unassigned in the report's stored labels; do not touch any profile.
- Stored labels live in the report's reviewed payload (`speaker_labels: { [event_id]: personId | null }`) so `speaker_turns` can reflect them on later reads.
- Relabeling requires the report to be ready; allowed before or at confirm. Applying relabels does not by itself confirm.

On report confirm, delete `assistant_turn_embeddings` for the meeting's sessions in the same transaction (labels are now materialized onto persons).

## Auto-Identification in Later Meetings

No extra configuration. Once profiles exist on participant persons, `analyze()` matches them and `transcript.final` carries `identified_person_id`. The event timeline used for reports keeps the estimate-based `speaker` label; person identity is displayed from `identified_person_id` and refined by manual labeling.

The `transcript.final` speaker remains an estimate; the prompt already warns the model not to treat speaker labels as proof of identity.

## Error Handling

- Upload: unsupported type, empty, oversized, undecodable, or no usable speech → `400` with a short code/message; never leak provider/ffmpeg stderr.
- Upload while speaker encoder busy/unavailable → `503` `speaker_calibration_unavailable` (reuse existing copy).
- Relabel with unknown event/person/non-participant → `400`.
- Missing embedding for a labeled turn (e.g., turn predates the feature) → `409` "Turn embedding is unavailable for labeling".
- Person without a profile is silently skipped during matching.

## Testing

- **Unit: `meeting-report-content`** — prompt includes the new field; `parseReport` accepts, trims, and bounds `counterparty_behavior_observations`; empty fallback.
- **Unit: `meeting-report-review`** — the field is editable and validated; `append_behavior_notes_to_person` only appends on confirm, respects 10000 limit and separator.
- **Unit: `speaker-calibration` / analyze** — owner match wins; person match sets `personId` above 0.6; below it falls to other/unknown; model mismatch is ignored; embedding returned is normalized.
- **Unit: audio decode** — fixtures for MP3 and OGG decode to 16 kHz mono; invalid/oversized rejected; (test can be skipped if `ffmpeg` is absent, matching the repo's existing skip pattern).
- **Unit: speaker profile upsert** — averaging, re-normalization, `samples`, model isolation, clear.
- **HTTP: upload + relabel + re-meeting** — upload a sample to a person (with ffmpeg); run a live session whose audio resembles the profile and assert `identified_person_id`; end meeting; relabel a turn; confirm; assert the embedding landed on the person and turn embeddings were deleted.
- **Regression** — existing `tests/speaker-attribution.test.ts` and report tests still pass; note the existing `identify()` path stays for non-meeting use.

## Migration

- `people.speaker_profiles JSONB NOT NULL DEFAULT '{}'`
- new table `assistant_turn_embeddings` as above
- Prisma migration via the normal `prisma migrate` flow; `prisma generate` updates the client.

## Rollout Order

1. Report field `counterparty_behavior_observations` + edit + optional append-to-notes.
2. Person notes into live hint context.
3. `Person.speakerProfiles`, `AssistantTurnEmbedding`, per-turn `analyze()` and persistence.
4. Upload endpoint + ffmpeg decode + Docker change.
5. Relabel endpoint + `speaker_turns`/`participants` read model + confirm cleanup.

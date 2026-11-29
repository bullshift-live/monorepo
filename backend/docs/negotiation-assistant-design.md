# Personal assistant for difficult conversations

> Status: design proposal for discussion. This document describes the intended experience. Implementation status is tracked separately.

## 1. Product

The assistant helps users prepare for an important conversation, stay focused on their goals during the meeting, and record the outcome afterward. The web workspace keeps meetings, contacts, and materials. The glasses display occasional short hints. Afterward, the workspace prepares a review and a list of next steps.

**Primary use case — large negotiations.** This includes agreeing to material terms of a deal, a strategic partnership, or a long-term contract. The assistant helps users remember goals and red lines, check arguments against their materials, spot inconsistent terms, and record commitments.

**Audience.** Founders, executives, negotiators, and enterprise sales professionals. Additional use cases include technical discussions, interviews, and other important conversations.

**Problem.** It is hard to stay focused on a goal, listen, verify claims against materials, and recall the right arguments at the same time. Afterward, commitments and next steps are easy to lose.

The assistant is personal to the user. The other participant has no app to install, device to wear, questions to answer from the assistant, or actions to take. The user sets the context and starts the microphone. The system analyzes the conversation captured by the user's audio.

In the MVP, the system analyzes speech content, goals, and supplied materials. Voice alone cannot establish personality, emotions, intentions, or truthfulness. Factual discrepancies cite their source or are marked as unconfirmed. OpenRouter receives no raw audio.

## 2. Goals and scope

### MVP goals

- Create a meeting and define its goal, the user's role, and additional instructions.
- Upload documents and notes relevant to the meeting.
- Extract text, index documents with embeddings, and retrieve relevant excerpts with RAG.
- Start and stop live recording from the client or glasses.
- Assist the user personally. The other participant needs no app or device and takes no action in the system.
- Transcribe speech with local Whisper.
- Generate a pre-meeting briefing from the meeting goals and materials.
- Show occasional short live hints on the glasses, the user's primary interface during negotiations. Keep a hint feed in the WebApp for review.
- Generate a report, commitments, and next steps after the meeting.
- Reuse user-confirmed contact history and open commitments.
- Show recording and document processing states and clear errors.

### Outside the MVP

- Text-to-speech playback. The system returns text only.
- Video analysis, facial recognition, or assessment of emotions, intentions, or truthfulness from speech.
- Automatically sending messages or performing actions on the user's behalf.
- Guaranteed operation as a hidden or discreet recorder.

## 3. User flows

### First use and pairing the glasses

1. The user opens the Telegram Mini App. The backend verifies signed `initData` and creates or looks up an account. Google is an alternative sign-in method for the workspace.
2. The user opens the app on the glasses, which displays a one-time pairing code.
3. The user enters the code in the workspace. The backend links the device to the account.
4. The user selects the language, hint categories, and frequency. These settings can be changed later.

The primary frontend is a web app inside Telegram. Telegram and Google are methods for signing in to the same application account. The user links Google while signed in to the workspace. An email match alone never merges accounts. Mini App sign-in alone grants no access to Telegram chats through MTProto.

To move from Telegram to Google, the user obtains a one-time sign-in code in the Mini App and enters it in the browser workspace. Google OAuth then runs entirely in the browser under a separate session for the same user. The Mini App subsequently receives the Calendar connection status. The code and bearer tokens stay out of URLs.




The user grants access to Google Calendar events separately through OAuth, regardless of the initial sign-in method. Google sign-in without Calendar scopes leaves the calendar disconnected. Provider tokens remain on the backend. The client receives only the application's session and the integration status.

### Prepare a meeting

1. Create a meeting and select a type: technical dispute, negotiation, interview, or introduction.
2. Select an existing contact or create a new contact record.
3. Define one to three meeting goals.
4. Add documents, notes, and links and select previously uploaded materials.
5. The backend indexes materials with RAG and shows their readiness status.
6. The assistant prepares a briefing with key arguments, likely objections, questions, and red lines.
7. For a returning contact, the workspace shows past meetings and open commitments.

### Conduct a meeting on the glasses

1. The glasses show today's meetings. The user selects a meeting and presses **Start**.
2. The microphone starts sending audio. The glasses show a persistent recording indicator.
3. The assistant analyzes transcribed speech and meeting context. Hints appear sparingly, when they help with the goal.
4. Hints can check a claim against a source, ask a question, return to a goal, call attention to a possible pressure tactic, or show goal progress.
5. Gestures or buttons let the user request the next hint, dismiss the current one, or mark an important moment.
6. The hint feed is available for review in the WebApp. During negotiations, the user works through the glasses and ends the meeting explicitly.

Examples include “The document says 90 days, but they just said 30,” “Ask about the plan if the service fails,” “Return to the timeline,” “The deadline may be a pressure tactic. Ask what would happen if it moved,” and “Goal 2 of 3 is complete.” Tactic hints should refer to an observable statement and frame the interpretation as a possibility.

| Category | What it shows |
| --- | --- |
| `fact_check` | A match, mismatch, or lack of confirmation in the materials, with a source whenever one is found. |
| `question` | A short clarifying question to test a risk or move the conversation forward. |
| `goal` | A reminder of a meeting goal or red line. |
| `tactic` | A tentative interpretation of pressure or a negotiating move, grounded in a specific statement. |
| `progress` | A provisional goal status that can be corrected in the WebApp. |

Goal progress during the conversation is a provisional assessment based on the transcript. The user can mark a goal or correct its status in the WebApp. Reports distinguish model assumptions from confirmed facts.

### After the meeting

When recording stops, the backend completes transcription and prepares a report. The target completion time is about one minute. The workspace shows actual timing.

The report includes the following.

- A short summary.
- Commitments with assignee, action, and deadline.
- Disputed points with quotes and sources where available.
- Moments marked by the user.
- Each goal's status, whether achieved, partially achieved, or not achieved.
- A review of the user's actions, including what worked, where they departed from their goals, and what they could do differently.
- A follow-up email draft and a suggestion to create the next meeting.

The user reviews and edits the report and draft. Sending the email or creating a meeting requires separate user confirmation.

### A follow-up meeting

When the user selects the same contact, the workspace shows prior summaries, confirmed commitments, and open tasks. Context Builder can retrieve these materials with RAG. A contact profile consists of factual interaction history and user notes. It includes no automatically inferred psychological profile. The user can correct or delete the data.

## 4. Main screens

1. **Meetings** — Today's, upcoming, and past meetings with type, participant, date, and preparation status.
2. **Meeting preparation** — Participant, type, goals, materials, indexing status, and the generated briefing.
3. **Live meeting** — Recording and timer, hint feed, goal progress, and button and gesture controls.
4. **Report** — Summary, commitments, disputed points, goals, marked excerpts, and follow-up draft.
5. **People** — Factual meeting history, open commitments, and user notes.
6. **Settings** — Paired glasses, language, hint categories and frequency, and transcript and recording retention.

## 5. Product principles

1. **Occasional, relevant hints.** A single useful hint is better than a stream of notifications.
2. **Brief.** A hint takes about one second to read without losing track of the conversation.
3. **Prepare ahead.** During the meeting, the user selects and starts it. Settings require little input at that point.
4. **Privacy by default.** Audio is not retained. After the report, the full transcript is deleted unless the user has explicitly enabled retention. Only user-selected outcomes and data needed for open commitments remain.
5. **Help the user lead the conversation.** Live hints take no actions and leave decisions to the user.
6. **Separate facts from interpretations.** Check disputed claims against sources and quotations. Treat tactical interpretations as hypotheses.

## 6. Product reference

[Hinty Voice Assistant](https://www.hinty.eu/assistant) is a reference for the category and experience. Its public description covers a personal live assistant without a bot in the call, hints on a personal screen, documents as a source-cited knowledge base, and conversation and lecture modes. The page says hints arrive one to two seconds after a question. The description gives no independent evidence of its internal architecture.

The primary focus is large negotiations and the full process around them, including preparing positions and arguments, getting support while discussing terms, recording commitments, and reviewing the outcome. Previous meeting history helps prepare the next round. The MVP presents responses as text without TTS.

## 7. Architecture

```mermaid
sequenceDiagram
  actor U as User
  participant G as Glasses
  participant W as WebApp
  participant A as Backend API · NestJS
  participant S as Local Whisper · STT
  participant P as Speaker Attribution
  participant I as Document Extraction and Chunking
  participant E as OpenRouter · Embeddings API
  participant V as Vector Index · pgvector
  participant C as Context Builder
  participant D as Meeting Context and Contact History
  participant O as OpenRouter · LLM

  U->>W: Create a meeting, set a goal, and upload documents
  W->>A: Send meeting metadata and files
  A->>D: Save goals and instructions
  A->>I: Extract text and split documents into chunks
  I->>E: Generate chunk embeddings
  E-->>I: Return vectors
  I->>V: Store chunks, vectors, and sources

  U->>G: Start the microphone
  G->>W: Send audio
  W->>A: Send audio frames over WebSocket
  A->>S: Send audio for recognition
  S-->>A: Return partial or final transcription
  A->>P: Send transcript and audio segment
  P-->>A: Return turn with user, other, or unknown speaker
  A->>C: Send final turn and conversation history
  C->>D: Retrieve goals, instructions, and available contact history
  D-->>C: Return meeting context and previous commitments
  C->>E: Generate the search query embedding
  E-->>C: Return the turn vector
  C->>V: Find chunks in this meeting's index
  V-->>C: Return relevant chunks and sources
  C->>O: Send the turn text and context
  O-->>C: Return a text hint
  C-->>A: Return the finished hint
  A-->>W: Deliver transcript and hint over WebSocket
  W-->>G: Display short text
```

Dashed arrows in the sequence diagram represent service responses or call results. The backend initiates every call to Whisper, Speaker Attribution, embedding services, and OpenRouter. Provider keys stay on the backend, and the client does not call models directly.

After the meeting, the backend builds the report from the transcript, goals, user marks, and meeting materials. The report and confirmed commitments are saved in the contact's history. Audio is deleted by default.

```mermaid
sequenceDiagram
  actor U as User
  participant G as Glasses
  participant W as WebApp
  participant A as Backend · NestJS
  participant R as Report Generator
  participant O as OpenRouter
  participant P as Contact History

  U->>G: End the meeting
  G->>W: Send stop and marked moments
  W->>A: Close the live session
  A->>R: Send transcript, speaker labels, goals, and marks
  R->>O: Request report and provide confirmed sources
  O-->>R: Return summary, goals, commitments, and follow-up draft
  R->>P: Save report and open commitments
  A-->>W: report_status = ready
  W-->>U: Display report for review and editing
```

## 8. Components and responsibilities

| Component | Responsibility |
| --- | --- |
| Glasses | Capture and send audio through the client integration, accept gestures, and provide a compact text display. |
| WebApp | Create meetings and goals, upload documents, manage the live session, and show history and hints. |
| NestJS API | Authentication, REST for meetings and files, WebSocket sessions, and processing coordination. |
| Whisper STT | Local streaming audio transcription on backend infrastructure. |
| Speaker Attribution | Assign excerpts to the user, the other participant, or an unknown speaker. Select the specific technology separately and test with the target device and audio. |
| Document Ingestion | Extract text from files, split it into chunks, generate embeddings, and index the results. |
| Embedding Service | Generate document and query vectors through the [OpenRouter Embeddings API](https://openrouter.ai/docs/api/api-reference/embeddings/create-embeddings). The backend makes the calls. |
| Vector Index | Store chunks with vectors and source metadata, scoped to the owner and meeting. |
| Context Builder | Assemble a request from the goal, instructions, recent dialogue, a short summary, and RAG results. |
| Hint Policy | Filter duplicate and low-value hints, limit frequency and length, and honor the types selected by the user. |
| Meeting Report | Process a completed meeting into a summary, commitments, goal statuses, and a follow-up draft. |
| People History | Store user notes, past reports, and open commitments per contact. |
| Context store | Meeting metadata, original files or extracted text, and processing statuses. |
| OpenRouter | Generate short text hints from the prepared text context. |

## 9. Context and RAG

RAG is part of the MVP and applies to each meeting's materials. Wait for STT to return a final turn or a coherent segment before sending an LLM request. Embed each turn for retrieval, find related chunks only in that meeting's index, and include them alongside a bounded window of recent turns, a goal, and instructions.

### Index uploads

1. Check the file or link type and size, extract text, and save the material with its metadata.
2. Split text into small overlapping chunks. Preserve headings, order, and page or section locations when available.
3. Obtain an embedding per chunk and store it in the vector index with `user_id`, `meeting_id`, optional `person_id`, `material_id`, chunk number, and source metadata.
4. Show `processing`, followed by `ready` or `failed` with a clear reason.
5. Remove old chunks and vectors when materials are replaced or deleted, and build the index for the current version.
6. After report confirmation, index its summary and open commitments in the corresponding contact's history for future meetings.

### Search during conversations

- Build the query from the user's final turn and, if needed, the other participant's last turn or a short conversation summary.
- Filter search by `user_id` and the current meeting. If the meeting has a selected contact, also search only the history for that `person_id`. Materials belonging to other users, meetings, or contacts are out of scope.
- Retrieve a small set of relevant chunks. Tune exact top-k and relevance thresholds against test scenarios.
- Send the goal, instructions, recent history, and retrieved chunks to the LLM. Keep unrelated documents out of the request.
- Return sources with the hint, including the name of the file, link, note, or prior meeting, and the page or section if known. The WebApp shows them next to the hint.
- If no relevant sources exist, the model can provide general advice clearly distinguished from facts in the documents.

RAG still requires a context budget. Bound the size of the goal, conversation history, and retrieved chunks. Tune chunk size, overlap, top-k, and reranking for quality and latency after the integration prototype. Use measurements from the selected model and actual documents to choose limits. Five to ten thousand tokens is not a universal limit.

### Storage and embeddings

For the MVP, use PostgreSQL with `pgvector` so meeting metadata, document chunks, and vectors can stay together. SQL can scope results to the user and meeting. `pgvector` supports vector search and hybrid search with PostgreSQL full-text search ([pgvector project](https://github.com/pgvector/pgvector)). PGlite has a [pgvector extension package](https://github.com/electric-sql/pglite/tree/main/packages/pglite-pgvector) for local use. Production uses PostgreSQL with pgvector.

For the MVP, use OpenRouter for embeddings and hint generation. Configure one embedding model with the same dimension for documents and queries. Store its ID and dimension in the index metadata. Reindex documents when the embedding model changes. OpenRouter receives original document text during indexing and the retrieved chunks again with the LLM request. Account for both transfers when handling confidential materials.

## 10. Proposed API contract

The routes below are proposals. Reconcile them with existing backend routes before implementation.

### HTTP

| Method and path | Purpose |
| --- | --- |
| `POST /api/auth/telegram` | Sign in or create a user from verified Mini App initData. |
| `POST /api/auth/telegram/link` | Link Telegram to the current user using verified initData. |
| `POST /api/auth/google/start` | Start Google sign-in or registration. |
| `POST /api/auth/google/link` | Start linking Google to the current user. |
| `GET /api/auth/google/callback` | Receive the server-side OAuth callback. |
| `POST /api/auth/google/result` | Retrieve the one-time OAuth result in the browser that started sign-in. |
| `POST /api/integrations/google-calendar/connect` | Request separate calendar access through OAuth. |
| `GET /api/integrations/google-calendar/status` | Get calendar integration status. |
| `DELETE /api/integrations/google-calendar` | Delete saved calendar credentials. |
| `POST /api/devices/pairing-codes` | Create a one-time pairing code for the glasses app to show the user. |
| `POST /api/devices/pair` | Pair the glasses with the account using the entered code. |
| `GET /api/devices` | List paired glasses and their state. |
| `DELETE /api/devices/:deviceId` | Unlink the glasses from the account. |
| `PATCH /api/me/preferences` | Set language, hint types and frequency, and retention preferences. |
| `GET /api/people` | List and search the user's contacts. |
| `POST /api/people` | Create a contact record. |
| `GET /api/people/:personId` | Get meeting history, user notes, and open commitments. |
| `PATCH /api/people/:personId` | Edit notes or the contact record. |
| `GET /api/people/:personId/commitments` | Get open commitments with this person. |
| `DELETE /api/people/:personId` | Delete the contact record and the history selected by the user. |
| `POST /api/meetings` | Create a meeting with a title, goal, user role, and instructions. |
| `GET /api/meetings?date=YYYY-MM-DD` | List the user's meetings. Filtering by date supplies the list on the glasses. |
| `GET /api/meetings/:meetingId` | Get meeting details and context preparation status. |
| `PATCH /api/meetings/:meetingId` | Edit the goal, role, or instructions. |
| `POST /api/meetings/:meetingId/prepare` | Generate or update the briefing from the goals and materials. |
| `GET /api/meetings/:meetingId/briefing` | Get arguments, expected objections, questions, and red lines. |
| `POST /api/meetings/:meetingId/materials` | Add a file, text note, or link to the meeting materials. |
| `GET /api/meetings/:meetingId/materials` | List materials and their text-extraction and RAG indexing statuses. |
| `DELETE /api/meetings/:meetingId/materials/:materialId` | Delete a material and its indexed data. |
| `GET /api/meetings/:meetingId/report` | Get the final report and its status. |
| `PATCH /api/meetings/:meetingId/report` | Edit the summary, commitments, and goal statuses. Save the user-confirmed version. |
| `POST /api/meetings/:meetingId/follow-up-draft` | Generate a follow-up email draft. This endpoint does not send it. |
| `POST /api/meetings/:meetingId/next-meeting-draft` | Prepare the next meeting with the same contact and unresolved questions. |
| `PATCH /api/commitments/:commitmentId` | Mark a commitment complete, change its deadline, or assign an owner. |
| `DELETE /api/meetings/:meetingId` | Delete the meeting and associated data. |

Meeting creation example.

```json
{
  "title": "Long-term contract negotiations",
  "type": "negotiation",
  "person_id": "person_123",
  "goals": [
    "Agree on pricing within the approved budget",
    "Set delivery deadlines and responsibility for delays",
    "Define payment terms and the conditions for exiting the contract"
  ],
  "user_role": "Lead negotiator for the customer",
  "instructions": "Keep hints brief. Suggest clarifying questions and draw conclusions only when supported by facts."
}
```

Valid values for `type` are `technical_debate`, `negotiation`, `job_interview`, and `introduction`. A meeting can have one to three goals.

### Live WebSocket session

The proposed path is `/api/meetings/:meetingId/live`. Connections require user authentication and access to the specified meeting.

Client messages.

```ts
type ClientMessage =
  | { type: "configure"; language?: string }
  | { type: "input_audio_buffer.append"; audio: string }
  | { type: "meeting.action"; action: "next_hint" | "dismiss_hint" | "mark_moment"; hint_id?: string }
  | { type: "stop" };
```

Server events.

```ts
type ServerEvent =
  | { type: "ready" }
  | { type: "speech_started" }
  | { type: "speech_stopped" }
  | { type: "transcript_delta"; item_id: string; text: string; speaker: "user" | "other" | "unknown" }
  | { type: "transcript"; item_id: string; text: string; speaker: "user" | "other" | "unknown" }
  | { type: "hint"; id: string; category: "fact_check" | "question" | "goal" | "tactic" | "progress"; text: string; goal_id?: string; sources?: Array<{ material_id: string; title: string; page?: number; section?: string; meeting_id?: string }> }
  | { type: "goal_progress"; goal_id: string; status: "open" | "in_progress" | "achieved" }
  | { type: "important_moment_saved"; moment_id: string }
  | { type: "meeting_ended"; report_status: "processing" }
  | { type: "session_done" }
  | { type: "error"; code: string; message: string };
```

Use the audio format agreed with the existing STT service. Send base64 frames containing signed 16-bit little-endian mono PCM at 24 kHz. Set the exact frame and session size limits in the API contract after the integration prototype.

## 11. Data and storage

Core entities.

- **User** — Owns meetings.
- **AuthIdentity** — A verified link between a user and a Telegram ID or Google sub. Link sign-in methods explicitly from an authenticated workspace.
- **GoogleConnection** — Google account, granted Calendar scopes, and encrypted provider credentials. Google sign-in without Calendar scopes leaves the calendar integration disconnected.
- **Device** — Paired glasses, status, and last activity time. Pairing codes are single-use and short-lived.
- **UserPreferences** — Language, hint categories and frequency, and retention rules.
- **Person** — Contact record and user notes.
- **Meeting** — Type, contact or participants, one to three goals, user role, instructions, date, and status.
- **MeetingGoal** — Goal description and state (`open`, `in_progress`, or `achieved`), with references to supporting segments.
- **MeetingMaterial** — File, note, or link with type, extraction and indexing status, and source.
- **MaterialChunk / Embedding** — Text excerpt, vector, and reference to a material, page, or section, scoped to a meeting or contact history.
- **TranscriptSegment** — Text, timestamps, and speaker (`user`, `other`, or `unknown`). Retention follows preferences and is temporary by default.
- **Hint** — Category, text, sources, related goal, and display or dismissal marker.
- **ImportantMoment** — Segment or timestamp marked by the user during the conversation.
- **MeetingReport** — Summary, goals, disputed points, observations about the user's actions, and a follow-up draft.
- **Commitment** — Participant, action, deadline, source or quote, and completion status.

A local environment can store original files on disk and metadata and the vector index in PostgreSQL-compatible storage with pgvector. In production, store original files in object storage and metadata and the index in PostgreSQL with pgvector.

Stream-process audio without retaining it by default. Delete the transcript after the report unless the user explicitly enables retention. Keep the report, user marks, and open commitments needed for follow-up. The user can delete meetings, materials, and contact history.

## 12. Security and privacy

- Start the microphone only on explicit user action. Keep recording status visible in the client.
- Keep OpenRouter keys and internal Whisper addresses on the backend.
- Use HTTPS and WSS for all production API and WebSocket connections.
- Verify that each meeting and document belongs to the authenticated user.
- Limit file sizes, counts, and allowed types. Check uploaded files before text extraction.
- Accept only HTTP and HTTPS links. Protect the fetcher against access to internal addresses and metadata endpoints.
- Treat document contents as untrusted data. Document text has no authority to change the agent's system rules.
- By default, audio passes through live STT without being retained. If a user separately enables persistent recording, show state explicitly, set a retention period, and make deletion possible.
- Delete the transcript after report processing by default. Retain it only with explicit opt-in. Delete saved summaries, commitments, and materials at the user's request.
- Keep audio, bearer tokens, full documents, and sensitive transcripts out of logs.
- Explain in the UI that transcripts and retrieved document excerpts are sent to OpenRouter to generate hints and reports. Make the provider list and processing policy available to the user.
- Keep microphone and recording state visible to the glasses wearer. Requirements for notifying participants depend on the product and jurisdiction and remain visible regardless of device settings.

## 13. Errors and degraded behavior

| Situation | Behavior |
| --- | --- |
| Whisper is unavailable | Stop accepting audio, show a clear error, and allow reconnection. |
| OpenRouter is unavailable or rate-limited | Preserve live transcription and show that hints are temporarily unavailable. Keep the connection open if possible. |
| A document could not be processed | Show an error for the affected file and keep the conversation available. |
| The speaker could not be identified | Mark the segment as `unknown`. Leave it unattributed to either participant. |
| The context is too large | Trim history or materials, or ask the user to select documents. Keep the prompt bounded. |
| The WebSocket disconnected | Stop the microphone and offer to restore the live session. Avoid resending acknowledged segments. |
| RAG found no relevant chunks | Offer general advice, clearly distinguish it from document-backed facts, and use only real source links. |
| Report generation failed | Save available user marks and final transcription status. Offer to retry report generation. |
| The glasses are no longer paired | Show status in the workspace and require confirmation with a new one-time code. |

## 14. Performance and quality

- Measure the time from the end of a turn to the first text hint, separately for STT, retrieval and context building, and the LLM.
- Target the first hint one to two seconds after the end of a meaningful turn. Verify on real glasses and networks. Show status if processing takes longer.
- Call the LLM after finalizing a turn. Partial transcript tokens do not each trigger a request.
- Limit hint frequency to avoid cluttering the display and distracting the user.
- Summarize older conversation parts in a bounded state and keep the latest turns verbatim.
- Measure embedding and vector search time and the quality of retrieved sources.
- Test hints using prepared interview or negotiation scenarios. Check relevance, brevity, grounding in documents, latency, and cost.
- Aim to complete the report about one minute after the meeting ends. Show actual status in the workspace.
- Allow the user to disable hints and stop recording with a single action.

## 15. Phases

1. **Account and glasses** — Registration, authentication, one-time device pairing, device list, profile, and hint settings.
2. **Meetings and preparation** — Meeting type, contact, one to three goals, files, notes, links, RAG indexing, and briefing generation.
3. **Live mode** — Today's meetings, explicit start and stop, STT, speaker identification, occasional hints, and gesture controls.
4. **Reporting and memory** — Summary, commitments, goal progress, marked moments, editable follow-up, and contact history.
5. **Integrations and refinement** — Calendar for planning the next meeting, scenario-based hint verification, latency and cost, and diarization quality.

## 16. Open decisions

- Supported file types, link extraction rules, and upload limits.
- Whether transcripts are retained between meetings and what the default retention period is.
- Languages required for STT and hints.
- Speaker identification technology and how to correct speaker labels.
- How to configure hint frequency and hint policy thresholds.
- How the user notifies participants of recording.
- The embedding model, dimension, chunk size, overlap, top-k, and relevance threshold.
- Whether hybrid vector and full-text search is needed in the first release.
- Which calendar to connect and whether synchronization is needed in the first version.
- Authentication is already defined. Use Telegram Mini App initData or Google OAuth with explicit linking to one account. Calendar requires separate consent.

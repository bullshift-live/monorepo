# Backend implementation checklist

This checklist covers the backend portion of the design document [negotiation assistant design](negotiation-assistant-design.md). Frontend, glasses UI, and visual behavior are out of scope except for the API and WebSocket contracts the backend must provide.

## Decisions and scope

- Large negotiations are the primary use case. Other meeting types are secondary.
- The backend returns text for responses, with no audio playback.
- The current STT path uses OpenRouter. A previous decision excluded local Whisper from this phase. The text model receives no raw audio.
- RAG is part of the backend MVP. Search is scoped to the owner and meeting. Contact history is added separately.
- Transcript retention follows the user's preferences. Until the retention policy is implemented, the live feed is limited to the session lifetime of up to seven days. This is temporary.
- The system assists only the glasses wearer. The other participant needs no app or device and takes no action.
- Telegram Mini App and Google are account sign-in methods. Telegram sign-in alone does not grant access to MTProto chats.
- Mark an implementation item complete once the code exists and passes relevant checks. Track verification against a real server separately for external integrations.

## 0. Backend foundation and contract

- [x] Set up the NestJS API and local configuration.
- [x] Use PostgreSQL and Prisma as the main storage layer, with migrations and a foundational schema.
- [x] Document current HTTP and WebSocket routes and limits for clients in `docs/backend-foundation-api.md` and related contracts.
- [x] Verify and document a clean backend startup with migrations on a fresh environment.
- [x] Set up centralized structured logging, request and trace IDs, and safe redaction of secrets and personal data.

## 1. Account, authentication, and settings

- [x] Create accounts and sign users in with verified Telegram Mini App `initData`.
- [x] Support Google sign-in and explicit Google identity linking. A matching email alone never merges accounts.
- [x] Provide application bearer sessions with hashed tokens, expiration, and logout.
- [x] Support the Mini App handoff to an external browser using a one-time code.
- [x] Expose the profile and identities, and allow changes to language, hint types and frequency, and transcript preferences.
- [x] Connect Google Calendar separately from Google sign-in, using encrypted provider credentials and a read-only scope.
- [x] Read current events from the primary Calendar and use the selected event in the next meeting draft.
- [x] Verify OAuth unlinking and revocation, refresh, session expiration, and concurrent callbacks in integration scenarios.

## 2. Glasses and device management

- [x] Provide a short-lived, single-use pairing code and secure polling from the glasses.
- [x] Issue a device bearer token only after the user confirms the pairing code. Store only its hash in the database.
- [x] List and revoke devices. Check ownership for device access.
- [x] Give glasses read-only access to eligible meetings and live access to a meeting owned by the user.
- [x] Document and verify session and concurrent-device limits and device activity updates.
- [x] Handle revocation or expiration of a device token while its WebSocket is open.

## 3. People and meetings

- [x] Provide CRUD for contact records and user notes, with account isolation.
- [x] Provide CRUD for meetings, including type, participant, schedule, role, instructions, language, and hint preferences.
- [x] Limit meetings to one to three goals. Support goal status and inherit account preferences on creation.
- [x] List meetings by date. Glasses have read-only access to meetings owned by their user.
- [x] Expose contact history through an API that includes previously confirmed reports and open commitments.
- [x] Copy commitments from confirmed reports into the contact record. Show the action and links to statements. Allow editing of the assignee, due date, and status.
- [x] Add next-meeting preparation based on the contact, open tasks, and previous history.

## 4. Preparation, materials, indexing, and RAG

- [x] Define accepted file types and sizes and link-fetching rules. Reject unsupported formats safely.
- [x] Provide an API for adding, listing, and deleting meeting materials, including files, notes, and public HTTPS links. Use the statuses `processing`, `ready`, and `failed`.
- [x] Protect file and link uploads with limits, MIME and content validation, SSRF protection, and blocking of internal IP addresses and metadata endpoints.
- [x] Extract text from supported documents and preserve page or section locations, headings, and order.
- [x] Split text into overlapping chunks and store the extracted text and material metadata.
- [x] Deploy PostgreSQL with `pgvector` and add Prisma-compatible storage for vectors and search scope.
- [x] Use one selected OpenRouter model to embed documents and search queries. Keep the key on the backend.
- [x] Store the embedding model ID and dimension. Keep indexes with incompatible dimensions separate and support reindexing.
- [x] Isolate retrieval with SQL filters on `user_id` and `meeting_id`. Scope history to `user_id` and `person_id`.
- [x] Tune top-k, the relevance threshold, and the context size limit against test documents.
- [x] Return sources in the briefing for passages that were retrieved and cited. Use only verified sources, pages, and quotes.
- [x] Allow general advice when no relevant passages are found and clearly distinguish it from facts in the documents.
- [x] Show partial indexing progress. One material's failure leaves the remaining materials and the live session available.
- [x] Remove old chunks and vectors when materials are replaced or deleted. Reindexing must avoid duplicates.

## 5. External MCP sources (GBrain and compatible servers)

- [x] Add Prisma storage for MCP connections, OAuth flows, meeting-source relations, and briefings.
- [x] Start OAuth 2.1 Authorization Code with PKCE through the MCP SDK, using single-use state, issuer validation, and encrypted storage of client credentials and tokens.
- [x] Provide APIs to create a connection, handle callbacks, list connections and statuses, and disconnect. Keep secrets on the server.
- [x] Restrict MCP endpoints to public HTTPS and block unsafe redirect and network targets.
- [x] Connect to the server after the callback and run `initialize` and `tools/list`.
- [x] Reconnect to MCP with saved credentials and store updated access and refresh tokens after refreshing.
- [x] Set the connection to `reauthorization_required` if OAuth authorization fails.
- [x] Provide an API to read and replace a meeting's `connection_ids`. Accept only the current user's active connections and verify meeting ownership.
- [x] Allow only read-only GBrain tools in the backend: `query`, `search`, `find_pages`, and `get_page`. The MCP adapter exposes no write or administrative tools.
- [x] Pass MCP results as untrusted context and ignore prompt injection in external materials.
- [x] Return only actual MCP sources and citations, with errors scoped to the affected sources.
- [ ] Test the flow against a real GBrain OAuth client, including the callback allowlist, scopes, disabled DCR, and refresh.

## 6. Pre-meeting briefing

- [x] Have `POST /meetings/:id/prepare` produce a briefing based on the meeting type, goals, role, instructions, and selected MCP sources.
- [x] Add uploaded materials and RAG to the briefing (RAG-04).
- [x] Generate key arguments, expected objections, questions, and red lines.
- [x] Store a versioned briefing and its status. Repeated requests must avoid inconsistent results from parallel jobs.
- [x] Have `GET /meetings/:id/briefing` return the data and links to original sources.
- [x] Store a clear OpenRouter error, continue preparation if an individual MCP source is unavailable, and let the live session start regardless of briefing readiness.
- [x] Continue preparation when a single uploaded material fails indexing (RAG-04).

## 7. Live negotiation session

- [x] Create a meeting live session and associate it with the meeting and owner.
- [x] Authenticate WebSockets with user and paired-device tokens. Keep bearer tokens out of query strings.
- [x] Resume a session after disconnection using an event cursor and replay, without the client applying an event twice.
- [x] Process packet-based audio and text requests idempotently, running STT before the OpenRouter text response.
- [x] Return the transcript along with the text hint and save the event stream for session recovery.
- [x] Support manual text requests and the actions `next_hint`, `dismiss_hint`, and `mark_moment`.
- [x] Document batch OpenRouter STT after commit. Revisit partial events based on the results of `LIVE-02.1`.
- [x] Add calibration using an embedding of the owner's voice and the labels `user|other|unknown`. Track accuracy verification on glasses under `LIVE-03.3`.
- [x] Pass the final turn and context to Context Builder with a bounded turn window, a history summary, or both.
- [x] Retrieve RAG chunks from meeting materials before generating a live hint.
- [x] Add contact context after MEM-02.
- [x] Implement Hint Policy for selected types, brevity, deduplication, cooldown and frequency, and prioritization of occasional, useful hints.
- [x] Structure hints as `fact_check|question|goal|tactic|progress`, associate goals and sources, and distinguish model assumptions from facts.
- [x] Return `fact_check` only with a source or an explicit unconfirmed state.
- [x] Persist important moments and user edits to goal status with a reference to the segment or event.
- [x] Send recording state and errors to the client and finish cleanly on explicit stop. Support recovery after WebSocket loss.
- [x] Verify transcript retention based on the user's preferences and the product's retention period. Avoid storing raw audio by default.

## 8. Post-meeting report and memory

- [x] Mark the meeting completed and stop accepting new live requests when the user explicitly ends it.
- [x] Generate the report in a background job that can be retried or recovered, with a separate `report_status`.
- [x] Produce a short summary, commitments with assignees, actions, and deadlines, disputed points with quotes, marked moments, goal statuses, and a follow-up draft.
- [x] Distinguish confirmed facts and sources from conclusions and hypotheses. Use only verifiable quotes and speaker attributions.
- [x] Expose an API to read and edit the report and goal statuses. Store the user's version separately from unreviewed model output.
- [x] Index only user-confirmed summaries and open commitments in the contact's history.
- [x] Provide an API to regenerate a report after a transient error without losing the transcript or marked moments.
- [x] Save the follow-up as a draft only. Sending and creating a meeting require separate user action.

## 9. Privacy, security, and errors

- [x] Verify ownership of meetings, contacts, devices, and user integrations on the main existing routes.
- [x] Encrypt Google Calendar credentials and MCP OAuth credentials and tokens on the backend.
- [x] Verify that logs contain no bearer tokens, audio, full documents, or sensitive transcripts.
- [x] Document the transfer of transcripts and excerpts to OpenRouter and external MCP systems. Keep provider keys on the backend.
- [x] Cascade deletion of meetings, contacts, and accounts to materials, chunks, vectors, transcripts, reports, and connected sources according to retention rules.
- [x] Delete raw audio after processing. If persistent recording is ever added, require explicit opt-in, a retention period, and a visible indicator.
- [x] Place limits on authentication, upload, preparation, and live resources, including request rates, body sizes, session duration, queues, and OpenRouter cost.
- [x] Standardize safe errors for STT, OpenRouter, embeddings, documents, and MCP. A failure in an optional component must leave the rest of the live session available.
- [x] Stop accepting audio with a recoverable error if STT is unavailable. Preserve the available transcript if the LLM is unavailable.
- [x] Limit prompt and history sizes and trim older history to keep context bounded.
- [x] Apply SSRF restrictions to material links and all OAuth and discovery requests.

## 10. Quality, performance, and operations

- [x] Add checks for authorization and data isolation, migrations, and the main HTTP and WebSocket contracts.
- [x] Prepare large-negotiation scenarios to check the accuracy, brevity, relevance, and grounding of hints.
- [ ] Measure latency from the end of a turn to the hint separately for STT, retrieval and context building, and the LLM. Target one to two seconds.
- [ ] Measure indexing, embedding, and vector search times, the quality of retrieved excerpts, and model costs.
- [ ] Check report completion against the target of about one minute and show actual processing status.
- [x] Verify degraded scenarios, including OpenRouter rate limits and timeouts, documents still processing, empty RAG results, unavailable MCP, WebSocket reconnects, and expired tokens.
- [x] Verify PostgreSQL and background job recovery and reprocessing without duplicate events or materials.
- [x] Prepare production environment variables and secrets, HTTPS and WSS, migrations, backup and restore, and a deployment runbook.
- [x] Apply current migrations, deploy the backend to the VM, and run external HTTPS and WSS checks.
- [ ] Test negotiations on glasses, network switching on the phone, and meeting recovery.

## Outside the backend MVP

- TTS, video analysis, facial recognition, and inferring emotions, intentions, or truthfulness from a voice.
- Sending messages or emails automatically or taking actions on the user's behalf.
- Requiring the other participant to take action, install an app, or operate the system.

## Implementation tasks

The [subtask checklist](backend-design-subtasks.md) provides individual steps for every ID in the tables.

The checklist above describes the requirements. The tables below give the implementation order. Use the IDs in tasks and PRs. The **After** column lists technical dependencies. Tasks without dependencies can run in parallel. Each completion criterion describes an observable result.

After implementation, check a clean PostgreSQL instance and a copy of the test environment, then HTTP and WebSockets from the CLI, OAuth and GBrain, the glasses and timing, and backup recovery before deployment. See the [operations guide](backend-operations.md) for commands and the list of checks.

### Foundation and access (§0–3)

| ID | Task | After | Completion criterion |
| --- | --- | --- | --- |
| INF-01 | Clean startup and migrations | — | Migrations apply on an empty PostgreSQL instance and NestJS starts. The repository documents startup and upgrade commands. |
| INF-02 | Logs and request identifiers | — | IDs correlate HTTP, WebSocket, and background jobs. Logs contain no secrets, audio, or sensitive content. |
| AUTH-01 | Verify account and OAuth lifecycle | — | Covers logout, expiration, replayed callbacks, Google linking and unlinking, and Calendar token refresh. |
| DEV-01 | Device limits and activity | — | The contract documents device and WebSocket limits. Exceeding them returns a clear response, and device activity is updated. |
| DEV-02 | Revoke access to an open WebSocket | — | A revoked or expired device token loses access to the active session within the documented interval. |

### MCP and briefings (§5–6)

| ID | Task | After | Completion criterion |
| --- | --- | --- | --- |
| MCP-01 | Finalize OAuth and network restrictions | — | The callback follows the contract and passes the issuer to the SDK. Address validation applies to the actual connection used for the endpoint, discovery, and token exchange. Concurrent refresh preserves the stored refresh token. |
| MCP-02 | Retrieve context from selected MCP sources | MCP-01 | The backend calls only allowed tools with time and size limits. It returns excerpts, real links, and a safe error for each unavailable source. |
| MCP-03 | Verify a real GBrain connection | MCP-02 | OAuth with a registered client, reads, refresh, and transition to `reauthorization_required` after revocation all pass. A reachable GBrain instance and OAuth client are required. |
| BRF-01 | Add briefing start and retrieval | — | `POST /api/meetings/:id/prepare` returns 202. `GET /api/meetings/:id/briefing` reports status. Requests during processing reuse the existing job. |
| BRF-02 | Generate briefings through OpenRouter | BRF-01 | The result includes arguments, objections, questions, and red lines. Model output is validated. The provider error state allows a retry. |
| BRF-03 | Add MCP to briefing generation | MCP-02, BRF-02 | The model receives only selected sources as untrusted data. Citations refer to retrieved excerpts. Each source error is stored separately. |

### Materials and RAG (§4, §6)

| ID | Task | After | Completion criterion |
| --- | --- | --- | --- |
| MAT-01 | Note storage and API | — | The migration and API support creating, reading, and deleting notes for an owned meeting. Other users' data is inaccessible. The contract documents statuses and limits. |
| MAT-02 | Upload files and extract text | MAT-01 | Supported formats and sizes are documented. The system extracts text and available page locations. Errors are shown on the affected file. |
| MAT-03 | Secure link fetching | MAT-01 | Links pass network checks, redirects are checked, and request size and duration are bounded. The material retains the original URL. |
| RAG-01 | pgvector and index schema | INF-01, MAT-01 | Migrations enable pgvector. Chunks are associated with the material, owner, and search scope. The model and dimension are stored. |
| RAG-02 | Chunking, embeddings, and reindexing | RAG-01 | A note reaches `ready`. Replacement and job retries produce no duplicates, and deletion removes vectors. Files and links use the same pipeline after MAT-02 and MAT-03. |
| RAG-03 | Search meeting materials | RAG-02 | Search is scoped to the owner and meeting. Chunks include source locations. The threshold, result count, and context budget are documented. |
| RAG-04 | Add materials to the briefing | RAG-03, BRF-02 | The briefing includes verified citations to ready materials. Preparation continues on indexing failure or empty search results. |

### Live session (§7)

| ID | Task | After | Completion criterion |
| --- | --- | --- | --- |
| LIVE-01 | Separate transcription from hint generation | — | The client can access the final transcript if the LLM fails. The WebSocket contract documents STT errors and recording state. Existing packet-based clients still work. |
| LIVE-02 | Clarify streaming STT behavior | LIVE-01 | Post-commit latency is measured on the current OpenRouter path. Results inform a decision on partial events. If partial events are needed, a separate task documents the chosen transport. |
| LIVE-03 | Calibration and speaker identification | LIVE-01 | Calibration is evaluated using audio from the glasses. The server uses `unknown` when confidence is too low. |
| LIVE-04 | Build bounded context | LIVE-01 | The context includes goals, instructions, and recent turns within a defined budget. RAG and history follow RAG-03 and MEM-02. The live session continues if either fails. |
| LIVE-05 | Hint structure and frequency | LIVE-04 | Categories, goal links, and sources are validated. User preferences set frequency and categories. Duplicates are suppressed, and unsupported fact checks are clearly labeled. |
| LIVE-06 | Important moments and goal progress | LIVE-01 | Marks and manual goal edits have an event or segment reference, persist after reconnect, and are available to the report. |

### Reports, memory, and calendar (§1, §3, §8)

| ID | Task | After | Completion criterion |
| --- | --- | --- | --- |
| REP-01 | End the meeting and queue the report | LIVE-01 | Explicitly ending the meeting stops new packets and creates one report job. Request retries and process recovery create no duplicate job. |
| REP-02 | Generate and return the report | REP-01, LIVE-06 | The API returns status, summary, goals, commitments, disputed and marked moments, and a letter draft. The operation can be retried after failure without losing marks. |
| REP-03 | Edit and confirm the report | REP-02 | The user can save and confirm their edits. The model-generated version is stored separately. The letter stays a draft. |
| MEM-01 | Commitments and contact record | REP-03 | The contact record shows confirmed reports and open commitments with their source, owner, deadline, and status. The owner can correct the data. |
| MEM-02 | Search contact history | MEM-01, RAG-03 | The index contains confirmed data. Search is scoped to the owner and selected contact. Edits and deletion update the index. |
| MEM-03 | Draft the next meeting | MEM-01 | The API returns a draft based on open questions and history. Saving the meeting requires user action. |
| CAL-01 | Read Google Calendar events | AUTH-01 | Event retrieval uses a read-only scope and handles time zones, updates, and deleted events. |
| CAL-02 | Use the calendar for planning | CAL-01, MEM-03 | Calendar data is available while preparing the next meeting. The backend handles a disconnected calendar. |

### Privacy, quality, and release (§9–10)

| ID | Task | After | Completion criterion |
| --- | --- | --- | --- |
| PRIV-01 | Audio and text retention | REP-01 | Audio is deleted after successful processing, failure, or an abandoned upload. The default transcript policy and retention period are documented and applied to history and WebSocket replay. |
| PRIV-02 | Delete user data | RAG-02, REP-03, MEM-01 | Deleting a meeting, contact history, or account removes related data under the established policy, including files and vectors. |
| PRIV-03 | Limits and data transfer disclosure | INF-02 | Limits cover sizes, queues, sessions, and provider requests. The docs explain what goes to STT, OpenRouter, and MCP. |
| QA-01 | End-to-end and degraded scenarios | BRF-03, RAG-04, LIVE-05, REP-03 | Checks cover access isolation, migrations, the HTTP and WebSocket contracts, connection loss, provider failures, job retries, and partial results. |
| QA-02 | Measure latency, quality, and cost | QA-01 | Scenarios for large negotiations measure STT, retrieval, response, indexing, and reporting. Results are compared with the targets of one to two seconds for a hint and about one minute for a report. |
| OPS-01 | Prepare operations | INF-01, INF-02 | Production configuration, HTTPS and WSS, migrations, and backup restoration are documented. Restoration has been exercised in a separate environment. |
| OPS-02 | Deploy and verify on glasses | OPS-01, QA-02 | Migrations are applied and the full preparation → live → report workflow runs on the VM and glasses. The result of MCP-03 is recorded separately for GBrain. |

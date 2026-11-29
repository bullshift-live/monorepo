# Backend implementation subtasks

The [main checklist](backend-design-implementation-checklist.md#implementation-tasks) describes task order and dependencies. Every step has an ID. Check off a step after achieving its stated outcome. Steps within each task are in working order, and dependencies between sections are noted where they apply.

Verification items stay open until the checks are run. See the [operations guide](backend-operations.md) for startup, migration, testing without the frontend, and test environment commands. The [API contract](backend-foundation-api.md) covers HTTP and WebSocket.

OAuth and Calendar checks with mocked provider responses cover the contract and error handling. Testing real Google credentials and the Telegram Mini App still requires provider setup. The [test environment](backend-operations.md#staging-environment) offers browser diagnostics and a CLI.

## INF-01 — Clean startup and migrations

- [x] `INF-01.1` Document the commands for starting an empty PostgreSQL instance, applying migrations, and starting NestJS with the minimum environment variables.
- [x] `INF-01.2` Run migrations on a separate empty database and repeat the operation with no changes.
- [x] `INF-01.3` Test the upgrade from the current test environment schema on a database copy and document the startup check command.

## INF-02 — Logs and request identifiers

- [x] `INF-02.1` Generate a request ID for HTTP and a connection ID for WebSocket. Return the identifier to the client.
- [x] `INF-02.2` Pass the meeting and operation IDs to background jobs. Pass the operation ID to OpenRouter in `X-Request-ID`.
- [x] `INF-02.3` Set up an allowlist of log fields and verify it against OAuth, STT, and document processing errors.

## AUTH-01 — Verify account and OAuth lifecycle

- [x] `AUTH-01.1` Verify user token expiration and revocation of the current session on logout.
- [x] `AUTH-01.2` Check explicit Google linking for sign-in, Google Calendar disconnection, account conflicts, and single-use callbacks.
- [x] `AUTH-01.3` Verify refreshing the Calendar token and prompting to reconnect after access is revoked.

## DEV-01 — Device limits and activity

- [x] `DEV-01.1` Document device, pairing, and concurrent live session limits in the contract.
- [x] `DEV-01.2` Enforce the limits at the corresponding entry points and return stable error codes.
- [x] `DEV-01.3` Update last_seen_at during authorized activity, with a limit on write frequency.

## DEV-02 — Revoke access to an open WebSocket

- [x] `DEV-02.1` Set the maximum delay between token revocation and closing an active WebSocket.
- [x] `DEV-02.2` Reuse the device principal check when processing commands and periodically checking the socket.
- [x] `DEV-02.3` Verify that revocation closes the glasses session and that the user can resume the meeting with their own token.

## MCP-01 — Finalize OAuth and network restrictions

- [x] `MCP-01.1` Align the callback route in the controller, contract, and environment variable.
- [x] `MCP-01.2` Accept iss in the callback and pass it to the MCP SDK with code and state. Test replayed state and invalid issuer scenarios.
- [x] `MCP-01.3` Validate the address on the actual HTTPS connection for MCP, discovery, and token exchange. Test internal addresses and redirects.
- [x] `MCP-01.4` Serialize concurrent refreshes of a connection and preserve its valid refresh token if omitted by the provider.
- [x] `MCP-01.5` Align handling of denied authorization, expired flows, and reconnects through the existing API.

## MCP-02 — Retrieve context from selected MCP sources

- [x] `MCP-02.1` Load the selected connections by meeting and owner. Return the state of each unavailable connection.
- [x] `MCP-02.2` Build a bounded search query from the meeting topic and goals. Select a supported tool from the allowlist and validate its arguments.
- [x] `MCP-02.3` Bound response time, concurrency, and MCP response size for each preparation run.
- [x] `MCP-02.4` Convert responses into text excerpts with the connection ID and source locations supplied by the server.
- [x] `MCP-02.5` Check mixed results when one source responds, another is unavailable, and a third finds no materials.

## MCP-03 — Verify a real GBrain connection

- [ ] `MCP-03.1` Obtain the URL of a reachable GBrain instance and register the backend callback with its administrator. Verify read permissions.
- [ ] `MCP-03.2` Complete OAuth and read material with a known query. Cross-check the source against GBrain.
- [ ] `MCP-03.3` Verify refresh token persistence after refresh, reauthorization after revocation, and reconnection.

## BRF-01 — Add briefing start and retrieval

- [x] `BRF-01.1` Document briefing fields, statuses, and the responses for POST prepare and GET briefing in the contract.
- [x] `BRF-01.2` Atomically start one background job per meeting and return 202 with its state.
- [x] `BRF-01.3` Add GET with an ownership check, job status, and saved output.
- [x] `BRF-01.4` Recover interrupted processing or move it to a state that allows a retry.

## BRF-02 — Generate briefings through OpenRouter

- [x] `BRF-02.1` Build context from the meeting type, role, goals, instructions, and language.
- [x] `BRF-02.2` Request the four expected sections from OpenRouter and validate the response before saving.
- [x] `BRF-02.3` Save the output version and readiness status. On failure, store a safe error and allow a retry.

## BRF-03 — Add MCP to briefing generation

- [x] `BRF-03.1` Add MCP results from MCP-02 to the preparation job and pass them to the model as untrusted data.
- [x] `BRF-03.2` Resolve model citations against actually retrieved excerpt IDs and drop unknown IDs.
- [x] `BRF-03.3` Include each source's status in the response and verify briefing output with some MCP sources unavailable.

## MAT-01 — Note storage and API

- [x] `MAT-01.1` Document the note contract, response fields, and text limits.
- [x] `MAT-01.2` Add the Prisma material model, its meeting relation, and a migration.
- [x] `MAT-01.3` Implement creation, listing, and deletion with ownership checks.
- [x] `MAT-01.4` Test empty notes, exceeded limits, and attempts to read or delete another user's materials.

## MAT-02 — Upload files and extract text

- [x] `MAT-02.1` Document supported types, sizes, and original file retention rules.
- [x] `MAT-02.2` Accept multipart uploads and check their size and actual contents before parsing.
- [x] `MAT-02.3` Extract text with page numbers or available locations and pass it to RAG-02 when ready.
- [x] `MAT-02.4` Store a safe error for the affected file and clean up the file when deleted.

## MAT-03 — Secure link fetching

- [x] `MAT-03.1` Accept a public HTTPS URL and save it as the source location.
- [x] `MAT-03.2` Validate the IP address of the actual connection, block redirects, and bound response time and size.
- [x] `MAT-03.3` Extract text from supported content, send it through the shared indexing pipeline, and save an error for an unavailable link.

## RAG-01 — pgvector and index schema

- [x] `RAG-01.1` Enable pgvector in the PostgreSQL image and add the extension migration.
- [x] `RAG-01.2` Define fields for the material, owner, search scope, chunk order, and source locations.
- [x] `RAG-01.3` Specify the embedding model and dimension in configuration. Check compatibility on vector writes.

## RAG-02 — Chunking, embeddings, and reindexing

- [x] `RAG-02.1` Split extracted text into overlapping chunks and preserve their order and source locations.
- [x] `RAG-02.2` Request embeddings from OpenRouter in bounded batches and check their dimension.
- [x] `RAG-02.3` Publish the index for a material version and switch its status to ready only after writing it completely.
- [x] `RAG-02.4` Handle retries, replacement, and deletion without duplicate entries or leftover vectors.

## RAG-03 — Search meeting materials

- [x] `RAG-03.1` Embed the search query with the same model used to build the index.
- [x] `RAG-03.2` Filter search by owner and meeting and return source locations and relevance scores.
- [x] `RAG-03.3` Tune result count, threshold, and context budget using examples. Document empty results.

## RAG-04 — Add materials to the briefing

- [x] `RAG-04.1` Add retrieval to meeting preparation and use only relevant excerpts that fit the context budget.
- [x] `RAG-04.2` Resolve briefing citations using the returned original source locations.
- [x] `RAG-04.3` Test preparation with no results, indexing still in progress, and one failed material.

## LIVE-01 — Separate transcription from hint generation

- [x] `LIVE-01.1` Save the final transcript and publish its event before calling the text model.
- [x] `LIVE-01.2` Define recording-state events and separate STT and LLM errors. Document them in the WebSocket contract.
- [x] `LIVE-01.3` Test replay after LLM failure and compatibility with the current packet client events.

## LIVE-02 — Clarify streaming STT behavior

- [ ] `LIVE-02.1` Measure the time from commit to the final transcript using turns recorded on glasses. Document the measurement conditions.
- [x] `LIVE-02.2` Document batch OpenRouter STT after commit and WebSocket compatibility. Revisit partial STT after `LIVE-02.1`.

## LIVE-03 — Calibration and speaker identification

- [x] `LIVE-03.1` Define the owner's voice-sample format and retention period for the versioned embedding within a live session.
- [x] `LIVE-03.2` Compare turn embeddings with the owner's voice and assign `user`, `other`, or `unknown` based on confidence.
- [ ] `LIVE-03.3` Use recordings from the glasses to test the owner at different levels, another speaker at comparable levels, noise, and overlapping speech. Record label accuracy and computation time.

## LIVE-04 — Build bounded context

- [x] `LIVE-04.1` Gather goals, instructions, and a recent-turn window within a shared request budget.
- [x] `LIVE-04.2` Summarize older parts of the conversation once they exceed the window.
- [x] `LIVE-04.3` After RAG-03, add meeting search and continue if the index is unavailable.
- [x] `LIVE-04.4` After MEM-02, add bounded history context for the selected contact.

## LIVE-05 — Hint structure and frequency

- [x] `LIVE-05.1` Document the hint schema, its categories, and the format of goal and source references.
- [x] `LIVE-05.2` Validate model output and mark fact checks without a source as unconfirmed.
- [x] `LIVE-05.3` Apply type and frequency settings, length limits, cooldowns, and deduplication.
- [x] `LIVE-05.4` Test automatic hints and the separate next_hint action against the current contract.

## LIVE-06 — Important moments and goal progress

- [x] `LIVE-06.1` Save each important moment with its original event or segment ID. Repeated commands must not produce duplicates.
- [x] `LIVE-06.2` Save manual goal edits with a reference to the turn when available, keeping them separate from model estimates.
- [x] `LIVE-06.3` Verify that marks and edits are present after reconnect and make them available to report generation.

## REP-01 — End the meeting and queue the report

- [x] `REP-01.1` Document meeting state transitions on explicit completion and the cutoff for new packets.
- [x] `REP-01.2` Mark the meeting complete and create one report job in a single atomic operation.
- [x] `REP-01.3` Recover unfinished jobs after restart and return the existing job when a request is repeated.

## REP-02 — Generate and return the report

- [x] `REP-02.1` Gather transcript, confirmed sources, goals, and marks within a bounded context.
- [x] `REP-02.2` Validate the report structure and map quotes to original segments before saving.
- [x] `REP-02.3` Provide reads for report status and results with ownership checks.
- [x] `REP-02.4` Support recovery after failure and regeneration with the original marks intact.

## REP-03 — Edit and confirm the report

- [x] `REP-03.1` Add an API for editing validated report fields and goal statuses.
- [x] `REP-03.2` Store model output, the user's edited version, and confirmation separately.
- [x] `REP-03.3` Save edits to the follow-up draft and return it for the user to use directly.

## MEM-01 — Commitments and contact record

- [x] `MEM-01.1` Add commitments with an assignee, deadline, status, and provenance from a confirmed report.
- [x] `MEM-01.2` Return confirmed reports and open commitments in the contact record, with ownership checks.
- [x] `MEM-01.3` Allow editing status, deadline, and assignee. Repeated confirmation must not duplicate commitments.

## MEM-02 — Search contact history

- [x] `MEM-02.1` Index confirmed summaries and open commitments with the owner and contact IDs.
- [x] `MEM-02.2` Add search for a selected contact and verify isolation from materials belonging to other contact records.
- [x] `MEM-02.3` Update or delete chunks when records are edited, commitments are closed, or history is deleted.

## MEM-03 — Draft the next meeting

- [x] `MEM-03.1` Gather the latest confirmed outcomes and open questions for the selected contact.
- [x] `MEM-03.2` Return draft goals and a draft next meeting through a separate API.
- [x] `MEM-03.3` Verify that saving a draft requires the user to explicitly create the meeting.

## CAL-01 — Read Google Calendar events

- [x] `CAL-01.1` Retrieve events in the specified range through the existing Calendar connection.
- [x] `CAL-01.2` Normalize time zones and all-day events and handle updated and deleted events.
- [x] `CAL-01.3` Test partial results, provider errors, and scope limited to the current user's calendar.

## CAL-02 — Use the calendar for planning

- [x] `CAL-02.1` Determine which calendar data is needed to prefill the next meeting.
- [x] `CAL-02.2` Add it to the planning response and keep drafts available when the calendar is disconnected.
- [x] `CAL-02.3` Document the date format in the API and how to repeat the request after reconnecting Calendar.

## PRIV-01 — Audio and text retention

- [x] `PRIV-01.1` Document default transcript retention and its duration, including temporary retention until the report is ready.
- [x] `PRIV-01.2` Clear incoming audio frames after processing, on error, or when an incomplete request expires.
- [x] `PRIV-01.3` Apply text deletion rules to transcripts, history, and WebSocket replay, retaining permitted report data.

## PRIV-02 — Delete user data

- [x] `PRIV-02.1` Map relationships and deletion rules for a meeting, a contact, and an account.
- [x] `PRIV-02.2` Clean up extracted materials, vectors, transcripts, reports, and integration relations at the corresponding PostgreSQL deletion points. Source files in the current formats are processed in memory.
- [x] `PRIV-02.3` Test repeated operations and atomicity on PostgreSQL failure. Test object-storage failure once it is integrated.

## PRIV-03 — Limits and data transfer disclosure

- [x] `PRIV-03.1` Align HTTP and WebSocket size and duration limits and include them in the contract.
- [x] `PRIV-03.2` Bound queues, concurrent jobs, and provider requests.
- [x] `PRIV-03.3` Document which data each processing path sends to STT, OpenRouter, and MCP.

## QA-01 — End-to-end and degraded scenarios

- [x] `QA-01.1` Verify migrations and the access matrix for the owner, another user, and glasses.
- [x] `QA-01.2` Run preparation, reconnect with replay, end of meeting, and report confirmation.
- [x] `QA-01.3` Simulate provider errors and timeouts, empty search results, unavailable MCP, and expired tokens.
- [x] `QA-01.4` Interrupt processing and verify queue recovery without data loss or duplicates.

## QA-02 — Measure latency, quality, and cost

- [x] `QA-02.1` Prepare reference scenarios for large negotiations with expected hints and sources.
- [ ] `QA-02.2` Measure STT, search, hint, and report latency and compare the results with the design targets.
- [ ] `QA-02.3` Assess citation quality, hint brevity and frequency, and record request and indexing costs.

## OPS-01 — Prepare operations

- [x] `OPS-01.1` Document production environment variables, secrets, and HTTPS and WSS configuration.
- [x] `OPS-01.2` Document the sequence for deployment, applying migrations, and verifying the service.
- [x] `OPS-01.3` Make a backup and test restoring it in a separate environment.

## OPS-02 — Deploy and verify on glasses

- [x] `OPS-02.1` Apply migrations and deploy the verified build to the VM.
- [ ] `OPS-02.2` Run preparation, live mode, a network switch with reconnect, and reporting on the glasses.
- [ ] `OPS-02.3` Record the version, verification results, and GBrain connectivity result from MCP-03.

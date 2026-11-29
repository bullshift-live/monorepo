# Client review and verification

Reviewed the client routes, account and workspace providers, Google Calendar integration, GBrain integration, meeting editor, reports, recording lifecycle, Even Hub adapter, translations and build/test configuration. Changes are confined to the client repository.

## Architecture findings

Calendar consent and Calendar HTTP access live in separate modules in features/google-calendar. Signed-in workspace state owns a one-use selection. The meeting editor consumes it and reuses the existing write path. Provider tokens stay in memory, the router carries no guest details and changing the interface language leaves conversation preferences independent.

A failed workspace list request previously hid Settings. Routes now gate the pages that need the workspace lists. Contact writes and list refreshes have separate retry semantics. The recording controller drains active audio when leaving the live page. Its native adapter deals with disconnect and rebuild events. Regression coverage exercises failed indicator updates, failed microphone stops and stalled WebSocket startup.

## Executed checks

| Surface | What was exercised |
| --- | --- |
| Static and build | ESLint, application and browser-test TypeScript checks, production Vite build, Even Hub package using SDK 0.0.10. |
| 29 Node tests | Calendar normalization and pagination, authorization outcomes and timeouts, editor identity and partial saves, binary framing, ACK/retry, segmentation, calibration, capture cleanup, lens layout and error fallback. |
| 28 Playwright scenarios | Isolated Docker Compose with a real workspace API and PostgreSQL. Coverage includes account login methods and offline logout, navigation during load failures, bilingual preferences, people, unscheduled meetings, materials, briefs, report review, follow-up, commitments, Google Calendar import, pending GBrain authorization recovery and live audio/device recovery. Individual tests use deterministic Google, GBrain, AI or device responses where documented in the fixtures. |
| Calendar-specific edge cases | Denied consent, expired grant, transient retry, empty and paged results, local dates, incomplete guest lists, duplicate names, mobile layout and input limits, cancellation and reload without writes, avoiding duplicate contacts after a failed save, companion browser guidance. |
| Native simulator | Opened the import route in the Even Hub simulator, verified system-browser guidance, then opened the workspace with a saved fixture meeting. Verified the meeting title on the native 576×288 framebuffer. |
| Speaker labels | The full run used a calibration sample and two fixture voices. The browser received both owner and other-speaker labels. In a separate run with freshly synthesized voices, the owner was identified and the second voice returned Unknown. Speaker classification accuracy is not established by these tests. |

## Remaining boundaries

Real Google consent and an actual calendar event require a configured OAuth client, an authorized origin and an account granting Calendar access. Tests covered the browser consent contract with a controlled identity provider. Real GBrain authorization, production AI quality, physical G2 hardware, mobile OS/browser variants and accuracy on natural speech remain unverified.

The import reads timed upcoming Meet events from the primary calendar. It uses the guest list Google exposes. The current workspace model stores contact names and meeting participants. There is no server-side external event or guest identifier, cross-device import deduplication, attendance reconciliation or ongoing sync.

The Even Hub packager accepts English in the manifest and rejects Russian as a manifest language. Runtime interface localization supports both English and Russian. The installed SDK requires companion 2.2.5 according to the packager. Server-provided error text continues to follow the existing client policy.

## Reproduce

Run `pnpm lint`, `pnpm build`, `pnpm test` and `make e2e-local` from the client checkout. Docker Compose provisions a separate test database. The isolated browser suite uses a dummy public Calendar ID and intercepts Google requests. Set `E2E_CHROMIUM_PATH` when using an existing Chromium installation. For the two-speaker path, set `E2E_PCM_FILE`, `E2E_CALIBRATION_PCM_FILE` and `E2E_OTHER_PCM_FILE` to suitable mono 16 kHz PCM16LE samples. See README.md for real Calendar setup.

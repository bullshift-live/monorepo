# Google Calendar import implementation plan

Use subagent-driven-development for the independent modules and verify them together.

**Goal** — Select an upcoming Meet event and review it in the workspace editor.

**Architecture** — A client-side provider handles Google consent, read-only pagination and normalization. The picker passes the selected event to the meeting editor in memory. The editor owns the existing save sequence.

**Stack** — React, TypeScript, Google Identity Services, Calendar v3, i18next and Playwright.

- [x] Provider in src/features/google-calendar/calendar.ts and authorization.ts. Test normalized events, filtering, attendee identity, cursor and authorization errors with Node.
- [x] Picker in src/features/google-calendar/CalendarImport.tsx. Register the meetings/import route and a link from Meetings. Exercise consent, empty results, retry, paging and cancel.
- [x] Adapt MeetingFormPage to receive one selected event, present guest identity and explicit contact selection, and save through the existing endpoints. Test no writes before submit and no duplicate writes on retry.
- [x] Document browser setup and companion workflow in README.md. Run the complete client lint, typecheck, unit, build and browser suites. Record provider substitutions and remaining coverage gaps.

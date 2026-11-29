# Knowledge Base implementation plan

Use subagent-driven-development. The backend owns the catalog, permissions and retrieval. React consumes the same account-scoped API in the library and the meeting editor.

- [x] Add a PostgreSQL migration and NestJS knowledge module. Test account isolation, selection replacement, draft status and the ten-item cap.
- [x] Parse local and Drive documents and store passages once. Support selecting accessible GBrain pages and checking the grant before retrieval.
- [x] Use explicitly selected evidence during preparation and live hints. Check disabled sources, missing evidence and audience and reminder filters.
- [x] Build the three library tabs, forms and upload states from the design export. Add navigation, English and Russian strings and narrow layouts.
- [x] Wire the searchable selector to saved drafts, including new meetings. Verify browser flows, both builds and database migrations.

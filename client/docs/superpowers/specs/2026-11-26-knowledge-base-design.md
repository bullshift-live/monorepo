# Knowledge Base

Use the supplied Knowledge and NewMeeting HTML exports and the “11 Knowledge base” image as the visual references. The library belongs to the signed-in Bullshift account. People mentioned in a meeting never implicitly grant the assistant access to their library items.

## Library

Add Knowledge Base to workspace navigation. Match the Documents, Rules and Decisions tabs, search, counts, forms, expandable document excerpts and per-item “Use in hints” switch. Support English and Russian and narrow companion layouts. Display processing, ready, failure and empty states from real data.

- Accept PDF, DOCX, TXT and Markdown up to 20 MB in the library. Extract supported text on the server with bounded parsing and index the passages once per document. Preserve their document reference and available location for citations. Enable Drive import for a linked account through the existing picker. Keep meeting-local uploads working with their existing limits.
- Store rule text, audience and reminder condition. Evaluate the audience and condition only after the user selects the rule. An on-demand rule applies only to requested hints.
- Store decision text, person, date and optional reference to an accessible source. An unsourced decision remains visible in the library and cannot supply evidence for a hint. Never fabricate a reference or usage count.

## Manual meeting selection

The meeting editor opens a searchable picker for documents, rules, decisions and accessible GBrain pages. Start with no library selections for new meetings. Each addition and removal is explicit. Show selected items and a single count out of ten. Preserve the selection when editing a draft. Multiple meetings can independently reference the same entry. Existing meeting materials and existing explicitly attached GBrain connections retain their current behavior.

The library switch controls eligibility for hints. Turning it on never attaches an item to a meeting. Turning it off keeps the user's selection visible, but suppresses that item from hints everywhere. Selecting a person or importing calendar guests never changes the selection. A GBrain page selection grants access only to that page for this feature, subject to the connection still being authorized.

## Backend and verification

Persist account-owned library records and meeting selections with stable IDs, foreign keys and uniqueness constraints. Validate account ownership, draft editability, duplicates and the ten-item limit server-side. Replace a draft selection atomically. Extend briefing and live retrieval to consider explicitly selected sources alongside existing meeting materials. Apply hint eligibility before passing passages to the model. Recheck access at retrieval time and retain source attribution. Use only accessible indexed passages for document evidence.

Test two accounts, two meetings sharing one document, an unselected document with matching text, a matching participant with no selected rules, a disabled selected item, an unsourced decision and a disconnected GBrain page. Verify upload, search, saved selections after reload, the selection limit, citations and the empty, loading and error states in Playwright at mobile and desktop widths.

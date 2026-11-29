# Speaker review implementation plan

- Extend the live feed and its event projection to render and correct segments. Test replay, simultaneous corrections and legacy transcripts.
- Generate evidence-backed per-contact report proposals. Revalidate speaker references during confirmation and invalidate corrected evidence. Exercise retries, conflicts and grouping with backend tests.
- Display and edit proposals in the report. Confirm only selected observations and retain existing report fields. Test Russian and English labels and partial review.
- Add profile file management to contact details. Test upload, replacement, removal and error handling against the existing multipart contract.
- Limit live participant notes to identified speakers in the current turns. Refine tactic coaching and compare positive and neutral cases through the configured model.
- Run lint, builds, both unit suites, isolated HTTP and browser suites, and package verification before integrating.

# Telegram connection, meeting materials and speaker review

## Telegram connection
The signed-in Bullshift user opens Integrations → Telegram. Offer a locally rendered QR code and a phone sign-in option reachable on the same screen, including in the companion. An authenticated Telegram mobile app scans and confirms the QR. Implement the Telegram MTProto QR flow on the backend, handling token expiry, data-center migration, cancellation and two-step verification. Refresh an expired QR while the dialog is open. Bind each attempt to the Bullshift user, terminate polling on close and keep login tokens out of logs. On success reuse the existing linked Telegram session and show chat selection. Reference: https://core.telegram.org/api/qr-login.

## Chat access
The integration card shows a selected count and an Edit action. The editor has search, compact full-row selection with a trailing fixed-size check indicator, accessible labels and keyboard focus. Preserve selections across filtering and pagination. Expose loading, empty results, load-more and retry states. Cancel discards local changes. Save submits the full selection with the existing expected selection for concurrency control. Explain conflicts and reload the current selection.

## Meeting materials
Use a shared Add material control on the meeting editor and details screen. Offer a knowledge base reference, a local upload and, when connected, Google Drive Picker. Preserve the existing URL attachment path. Display selected knowledge entries and meeting attachments together, retaining their distinct storage and access rules. On new drafts keep selections until the meeting is saved. Handle partial upload failures by retaining unfinished items for retry and avoiding duplicate meetings or successful attachments. Show pending, processing, ready and error states where applicable. Removing a library reference from a meeting only detaches it.

## Speaker review
Show speaker labels inline during capture. In the editable report show transcript segments with adjacent turns and a participant selector. Default to correcting exactly one segment. Offer an explicit second action showing the number of eligible segments for a recurring guest within the same recording session. Count distinct transcript segments, excluding mirrored response events. Preserve previously corrected segments outside the selected scope. Apply updates atomically and refresh report attribution and linked evidence after a successful edit. Retain existing protections for confirmed reports, generation in progress, revoked access and deleted transcripts. Explain unavailable editing in the report. Support review after the live session expires while retained transcript data is still authorized.

The current backend label operation checks live session expiry and derives a guest tag from the target segment. Verify and adapt those semantics for report review so choosing one segment cannot silently relabel a group.

## Verification
Cover browser and narrow companion layouts, keyboard chat selection, search across paginated results, cancel/save/conflict, QR renewal and phone fallback. Exercise all three material sources from a new draft and an existing meeting including cancellation and retry. Exercise single and group correction with multiple sessions, refreshed report, generation in progress and confirmed reports. Verify live transcript readability in the simulator. Distinguish simulated provider callbacks from a real Telegram account confirmation in test results.

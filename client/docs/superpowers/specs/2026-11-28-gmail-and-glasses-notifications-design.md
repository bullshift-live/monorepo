# Gmail and glasses notification preferences

## Account settings

The Integrations page has a master “Notifications on glasses” switch. The web app and Companion both expose this switch, the per-service switches, the Telegram chat selector and the Gmail filters. The master switch temporarily silences home arrivals and meeting overlays. Manual inbox browsing, counts, connection state and the individual settings remain available. Changes apply across devices and reconnects. Enabling alerts starts a fresh delivery window so messages received while muted do not cause a burst.

Telegram already has selected chats that grant access for features including meeting suggestions and contact context. The new notification selector operates within those grants. Offer “All allowed chats” (default for existing users) and “Choose chats”. An empty custom selection silences Telegram alerts. Losing a chat grant immediately removes its cards and eligibility for replies. A chat excluded only from alerts remains available in the manual inbox within its existing grant.

Replace the upcoming Gmail tile with a connection card showing the linked address, connect/reconnect/disconnect, its alert switch and the inbox filter. Default to unread Primary inbox messages. Offer all unread inbox messages or unread inbox messages matching any selected user label. Exclude spam, trash, outgoing messages and drafts. Persist label IDs, resolving their current names for display. Filter changes apply to the Gmail inbox and its alerts.

## Glasses experience

On the glasses, Integrations lists each connected service with its own unread count and a single “Notifications on glasses” on/off action. A swipe selects the action and a tap toggles it. It controls the same account preference as the master switch in the web app and Companion. Show its current state even when alerts are muted. Per-service switches, chat selection and mail filters are available only in the web app and Companion. Home displays the service name in the existing top-right arrival slot. During overlapping arrival windows rotate Gmail and Telegram at a readable cadence; repeated arrivals from one service cannot starve the other. Respect reduced motion with a stationary combined label. Replayed snapshots never generate arrival alerts. The home window begins at app launch. A live recording opens a new notification window at each start or resume.

A Gmail card shows sender and subject. The reader displays short messages directly. When the cleaned body exceeds two native reader pages, prepare a short summary of the sender’s request, dates and next action in the interface language. Offer the paginated original immediately, including while summarization is pending or unavailable. A message read or answered elsewhere disappears after synchronization. Opening a card locally allows reading and replying from the same screen.

Generate three short choices in the conversation’s language using the selected message and its own thread. Include a grounded affirmative choice where appropriate. Show recipient and chosen text before dispatch. Reply to the selected sender or valid Reply-To in the original thread. Reuse Telegram’s five-second confirmation, tap to send, swipe to cancel, background delivery and retry behavior. Recording continues during reading and replying.

## Service boundaries and delivery

Keep separate Google mailbox consent and refresh-token lifecycle under the account, using the existing browser/companion OAuth handoff. Request Gmail read-only and send access. Track local handling in Bullshift; synchronize external read state from Gmail. Expose expected Google Cloud setup for testing and publication. The backend alone handles Google tokens, message retrieval, MIME parsing, model calls and sending. Use plain text or converted HTML, discard quoted boilerplate for summaries, and avoid loading remote mail resources. Explain AI processing in the integration card.

Use a per-account Gmail history cursor with bounded initial/recovery sync, pagination, backoff and durable progress. Prefer incremental polling while a glasses inbox is active for the first release; Google Pub/Sub push adds cloud provisioning and expiring watches. Scope every lookup, cache entry and dispatch to its owning account and integration. Validate message access before generation and dispatch. Bind drafts to source message and thread, preserve RFC reply headers and guard retries against duplicate delivery. An ambiguous send result requires reconciliation before retry. Disconnect cancels pending work and removes the mailbox grant.

Share notification presentation, counters and gestures across providers; retain provider-specific access, content, generation and delivery. Keys include service and external ID. Account-scoped backend preferences drive eligibility, with server filtering and immediate client updates for open streams. Keep existing Telegram clients compatible during rollout.

## Acceptance checks

- Exercise browser and companion connection, renewal, revocation and disconnect. Verify account isolation, expired history recovery and no retroactive home alerts.
- Toggle global mute from the glasses, verify the new state in the web app and Companion, then re-enable from the app and verify on the glasses. Check that service switches and selectors appear only in the web app and Companion. Cover per-service mute, persistence, enable without replay, changed chat grants, empty selection and all Gmail filters.
- Simulate interleaved arrivals on the G2 bridge and check rotation, fixed header geometry, independent counts, remote reads, meeting windows and continuous audio.
- Verify short text, multipart HTML, long mail, delayed or failed summary, original pagination and replies to the correct thread when two subjects match.
- Verify optimistic count, cancel, rejection, ambiguous delivery and duplicate retry. Use isolated test mailboxes for real delivery. Distinguish live Gmail evidence from mocked API and glasses tests.

Google API references: [sync](https://developers.google.com/workspace/gmail/api/guides/sync), [threads](https://developers.google.com/workspace/gmail/api/guides/threads), [scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).

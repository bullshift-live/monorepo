# Account integrations and automatic meeting import

## Account and navigation

Settings links to a dedicated Integrations page in both the browser and the companion. Group Google sign-in, Calendar access and Drive file selection under Google, with separate controls for their capabilities. Show each GBrain connection and the linked personal Telegram account. Display the account or source name, pending authorization, connected, reconnect required, disconnected and configuration unavailable states as applicable. Network errors offer retry and preserve the last known status. Re-read status on return from an external browser. Provide English and Russian strings.

Google sign-in establishes the app identity. Disconnecting Calendar stops its background work and leaves the user signed in. Disconnecting a source leaves already imported meeting materials available. Preserve the existing development sign-in path for local testing before Google Cloud configuration.

## Calendar live mode

Offer a per-account opt-in switch for automatic import from the primary calendar. A server worker discovers upcoming timed events with another invited person or a Google Meet link, including in-person meetings with guests. Skip cancelled events, all-day events, declined invitations and personal time blocks without a guest or Meet link. Identify invitations using the Google event data, excluding the owner and room resources when counting guests.

Discover meetings even when the client is closed. An event created today for next week should appear after a successful sync. Keep discovery independent of the existing near-start briefing preparation window. Page through results, persist sync progress, retry transient failures and recover an invalid cursor by reconciling the calendar. Use the account, calendar and event instance identity so retries, recurring instances, manual imports and preparation converge on the right drafts. Preserve local goals, materials and participant edits. Reflect rescheduling on untouched drafts. Surface conflicts with locally edited times and cancellations without deleting the user's work. Turning off live mode stops automatic imports and preserves existing drafts. Refresh the meeting list while open and on return to the app.

## Drive

Offer Add from Google Drive alongside local materials on a meeting. Save a new draft before importing its first file. Use the backend Picker configuration and file import API with the temporary file-scoped access token for the linked Google account. Select one supported file at a time and allow repeated additions. Show progress, cancellation and actionable import errors. Refresh the materials after success. In a companion that requires an external browser, preserve the meeting and return to its materials after the picker flow. Keep temporary tokens out of URLs, logs and persistent client storage.

## Telegram and GBrain

Link Telegram to the signed-in app account using the existing phone, code and optional two-step password flow. Restore the linked account and selected chats when reopening the app. Allow the user to edit the authorized chats, accept or dismiss meeting suggestions and disconnect the account. Use the backend's suggestion snapshot and stream with reconnect. A disconnect must revoke the integration's access and stop future reads. Distinguish the app credential from the Telegram session credential.

Move existing GBrain connection management to Integrations. Preserve multiple sources, meeting-level selection and server-managed OAuth renewal. Reauthorize the affected connection when a provider revokes access.

## Session lifecycle and verification

Keep durable provider credentials on the server, scoped to the app account. Prefer account-authenticated server operations for restoring Telegram state across browser and companion. Renew eligible Google and GBrain grants server-side. Handle expiry, explicit revocation and missing provider configuration separately. Codes, passwords and Picker tokens are transient. Changing app accounts must never expose the previous user's connections or chats.

Cover cold starts, account switching, revocation, temporary provider outages, Telegram two-step verification, chat selection, suggestion replay and per-source disconnect. Exercise Drive selection, cancellation, multiple files and reimport. Exercise calendar eligibility, first sync, retries, duplicate prevention, recurrence, rescheduling and disabling live mode. Test both UI languages and the companion browser handoff. Use isolated providers for repeatable end-to-end tests and report real-provider checks separately when configured.

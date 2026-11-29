# Import scheduled Google Meet meetings

## User flow

Open Meetings and select Import from Google. Grant read-only access to Google Calendar in the browser. List upcoming timed events from the primary calendar with Google Meet conferencing. Expand recurring events into their individual occurrences, skip cancelled events, and support fetching more results. Convert the event start to the local date and time used by the meeting editor.

Selecting an event opens a draft in the existing editor with its title, time, Meet link and the available invitees. Show the link in the editable context field. Allow removing invitees, linking existing contacts, editing the draft and entering the required meeting goals. Save through the existing meeting and people APIs only when the user submits the form. Cancelling the preview leaves the workspace untouched.

## Contacts

Skip the signed-in attendee and calendar resources such as rooms. Use the invitee email as the fallback when the display name is absent. Distinguish invitees with identical names and different emails. Ask the user to choose before linking an imported invitee to an existing same-name contact. Show when Google has omitted attendee details. The client currently has no durable provider ID for cross-device deduplication of imported events or contacts.

## Authorization and client boundaries

Keep the workspace login independent of Google Calendar consent. Use the Google Identity Services token client in a supported browser with a configured public OAuth client ID, an authorized JavaScript origin and Calendar API enabled. Request calendar.events.readonly. Keep the Calendar access token in memory for this import flow. In the companion app, direct the user to import in their system browser and reopen the saved meeting in the same workspace. Existing browser handoff can be used to access that workspace.

Keep Calendar access, event normalization and provider-specific UI in a feature directory. Reuse the client meeting editor and shared data model. Supply English and Russian UI copy. Handle missing configuration, blocked popups, denied or expired authorization, empty results, partial attendee lists, paging and transient network errors.

## Verification

Exercise data mapping and date boundaries, duplicate names, attendee filtering, missing event data and pagination. Run browser scenarios for denied consent, selection, cancellation, editing participants, saving, retrying partial saves and opening the resulting meeting. Use deterministic Google responses for automated tests. Report separately whether real Google consent and a real calendar event were verified.

## References

- [Calendar events](https://developers.google.com/workspace/calendar/api/v3/reference/events)
- [Listing events](https://developers.google.com/workspace/calendar/api/v3/reference/events/list)
- [Browser token authorization](https://developers.google.com/identity/oauth2/web/guides/use-token-model)

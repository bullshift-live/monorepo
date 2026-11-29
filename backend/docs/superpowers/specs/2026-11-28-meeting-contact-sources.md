# Participant correspondence and meeting chat sources

## People

Expose email identities and the linked Telegram direct chat when creating or editing a contact. Reuse people_identities, including email addresses established by Calendar import. Preserve other addresses when editing one. Accept corporate addresses, normalize email consistently with Calendar and reject collisions with another contact. Offer authorized direct chats only. Show the chat title and available username and persist the stable peer ID. Removing a link takes effect for future retrievals in existing meetings as well.

## Meeting editor

Show source attribution alongside the participants. Personal correspondence follows the current participant list, including additional participants. Allow explicit selection of multiple authorized Telegram chats, including groups, in both create and edit flows. Preserve selections on unrelated edits and represent a chat selected by both routes once. Changing a meeting does not change integration permissions or glasses alert settings.

## Retrieval

Both briefing preparation and live fact checks resolve the current participant identities and explicit meeting selections. Search indexed messages in the authorized Telegram chats and cite the matching message with its chat and timestamp. Revalidate owner, current integration and grant at retrieval and when reusing cached evidence. Removing a participant drops the implicit source unless the same chat was explicitly selected. A revoked chat remains inaccessible through either route, including after a disconnect and reconnect until access is granted again.

For Gmail, prefer relevant indexed correspondence with participants based on normalized sender and recipient addresses. Apply this preference to lexical and semantic results, including already indexed mail. Keep other relevant authorized mailbox evidence available. The existing mailbox indexing preference and individual source exclusions still apply. Source preference alone is insufficient evidence for a claim.

## Acceptance scenarios

- Create and edit a contact with a corporate email and authorized direct chat. Reopen the contact and verify both links. Exercise an existing Calendar email, clearing, conflicting identity and a group passed as a direct contact.
- Create a meeting with two participants and two explicitly selected chats. Reopen it, change the participants and edit the selections. Check automatic attribution, deduplication, persistence and removal.
- During a meeting, use a conversational statement contradicting a fact recorded in a selected group. Verify a grounded hint cites the correct message. Verify that a comparable fact from an unselected group cannot produce a citation.
- Given relevant Gmail messages from a participant and another correspondent, rank participant evidence preferentially. When only an unrelated correspondent holds relevant evidence, allow that source. Verify behavior for pre-existing indexed mail.
- Revoke a Telegram grant, disable Gmail indexing, and attempt to submit a chat belonging to another account. Verify retrieval and cached evidence respect each boundary.

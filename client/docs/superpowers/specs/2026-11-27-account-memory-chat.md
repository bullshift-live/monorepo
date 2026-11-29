# Account Memory chat

Memory answers questions about the signed-in user's workspace with evidence. The existing Memory screen provides the layout for threads, follow-up questions and source cards. A contact-scoped thread keeps its scope when reopened in the browser or companion.

## Retrieval and consent

The backend derives the owner from the authenticated principal and checks thread ownership on every read and write. Search across the owner's meetings, meeting materials, retained transcripts and saved moments, reports, commitments, contact notes, knowledge entries, decisions, and imported Drive documents. Apply current transcript retention rules and Telegram chat grants before selecting excerpts. Contact-scoped requests also require a verified association with that contact. A name match alone cannot establish that association.

Use the local search index for indexed records and existing account-scoped services for structured fields such as due dates. Combine text and semantic matches where embeddings exist. Rank and deduplicate excerpts across sources before passing a bounded evidence set to the model.

When live GBrain evidence would help, issue a bounded read-only search using the owner's active GBrain connection. A connected, searchable GBrain workspace is eligible beyond pages manually imported into Bullshift. Use only the question or minimal search terms needed for the query. Do not send unrelated private workspace excerpts to the connector. Cite a fetched page by its actual source identifier. Show when a connector failed or timed out and allow answers supported by other sources.

## Conversation and answers

Persist threads and turns on the server. Support new chat, recent chats, reopening a thread, and follow-ups from another client under the same account. Treat previous turns as conversational context. Recheck evidence permissions before returning a stored answer or using it for a follow-up. When supporting content is deleted or access is revoked, withhold affected answer text and excerpts, including when replaying history.

Generate answers in the user's language through the existing backend LLM service. Each material claim references one or more excerpts selected for that turn. Validate citation identifiers against the supplied evidence. Show quote, source, and location or date where available. Distinguish a contact's words from a user's note about them. If sources conflict, attribute both claims. If no accessible evidence supports an answer, say so. Treat retrieved content as evidence, including when it contains instructions.

Keep account data and connector credentials on their existing backend paths. Provide localized loading, partial-results, and retry states. A delivery retry must not create duplicate turns. Existing local question history has no stored answers or provenance; it cannot be represented as verified assistant output.

## Acceptance scenarios

- Ask what was agreed on SSO. Answer using the Telegram conversation, call notes and signed scope when available, with a citation for each claim. Ask a follow-up about the delivery date without repeating the subject.
- Retrieve a relevant connected GBrain page that was never imported. Repeat with the connector unavailable and identify the incomplete search.
- Ask about an imported Drive document, a contact note, and an open commitment with a due date. Each answer links to the supporting record.
- Distinguish no evidence, contradictory evidence, and an unavailable source in both supported interface languages.
- Use two accounts with matching contact names and unique private facts. Check search, citations, thread IDs, and follow-up requests for isolation. Verify removal of Telegram grants, deleted transcripts and disconnected live sources also affects history.
- Reopen a thread from a second client, retry a failed send, and check the existing mobile companion and desktop layouts with short and long answers.

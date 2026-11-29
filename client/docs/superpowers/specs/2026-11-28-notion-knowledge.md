# Notion pages in workspace knowledge and meeting documents

## User flow

Connect Notion under Integrations using read-only OAuth. The user chooses what to share in Notion. Bullshift starts indexing all readable shared pages automatically and shows synchronization progress, the last successful refresh, and actionable errors. Companion uses the existing external browser handoff for authorization and reads the resulting connection status from the backend.

Knowledge Base lists each indexed page as a document with a Notion origin, title, source link, indexing state and readable excerpts. An update to a page replaces its indexed content under the same document ID. The user can use enabled documents in workspace hints and ask Memory questions with citations.

In a new or existing meeting, open Add material, choose the knowledge base and search for the desired Notion page by title. Select one or several individual pages alongside existing documents, rules or decisions, subject to the existing meeting source limit. Save, reopen, and remove individual selections using the existing meeting document controls. Selecting one page does not attach the entire workspace or its child pages. Explicit attachments are prioritized for that meeting’s preparation and live hints. Citations identify the page that supplied the passage.

## Storage, access and synchronization

Use the existing knowledge document, passage index, and meeting source references. Key imports by Bullshift account, connected Notion workspace and stable page ID. Store OAuth credentials encrypted on the backend. Scope queries and citations to the authenticated account. Track synchronization and retry work durably. Paginate discovery and page content, extract readable text from nested blocks, and index child pages as distinct documents. Deduplicate repeated discoveries. Render a pending or empty state when there is no indexable text.

Periodically rediscover shared pages and refresh changed content. Publish successful replacements atomically. Back off on rate limits and temporary failures. Only reconcile missing pages after complete successful discovery. On confirmed loss of access or disconnect, exclude affected pages from retrieval, preview and citations and invalidate stored source content. Previously saved meeting references may show an unavailable source. Distinguish an interrupted synchronization from revoked access.

## Glasses settings

Move the existing Notifications on glasses switch to Settings under Glasses, preserving its backend preference and the on-glasses control. Telegram chat selection, Gmail filters and provider-specific switches remain under Integrations.

## Acceptance

Exercise OAuth success, denied consent, reconnect, incremental updates, pagination, partial failure, revocation and account isolation with a simulated Notion API. Use the real Bullshift index and retrieval paths. Verify that an ordinary meeting statement about a fixture fact yields a hint citing the selected page, that Memory can find a shared page, and that removed access blocks further retrieval. Cover selecting one of two pages, persisting it after reload, editing its selection, and the notification preference across web and companion layouts. Live OAuth verification requires a configured Notion integration and a consenting test workspace.

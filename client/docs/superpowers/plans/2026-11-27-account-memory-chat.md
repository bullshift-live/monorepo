# Account Memory chat implementation plan

Implement the approved account-scoped chat with NestJS, PostgreSQL, OpenRouter and React. Use subagent-driven development for retrieval and UI and integrate the server orchestration in the same feature branches.

- [x] Local evidence. Implement MemoryLocalSources.search and resolve in src/memory/memory-local-sources.ts with owner/contact filters, current grants, retention, stable IDs and bounded results. Exercise cross-account and revoked evidence on PostgreSQL.
- [x] Live evidence. Implement MemoryGbrainSources.search and resolve in src/memory/memory-gbrain-sources.ts using verified connections, bounded searches and revalidated excerpts. Test unavailable and disconnected providers.
- [x] Chat API. Persist owner-scoped threads and idempotent turns, return only reauthorized answers, build bounded context and validate each generated claim's citations. Test follow-ups, ownership, retry and removal of access.
- [x] Client. Replace local word matching in MemoryPage with server threads, questions, localized statuses and linked evidence. Test with Playwright, including mobile and retries.
- [x] Integrate, build and verify from the account-scoped chat entry point.

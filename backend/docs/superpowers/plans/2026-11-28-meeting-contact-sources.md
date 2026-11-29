# Meeting correspondence implementation plan

1. Persist People identity edits transactionally using the existing Calendar and Telegram identity keys. Validate chat selection against the active owner's selected dialogs.
2. Store explicit meeting selections with cascading references to meeting and chat grants. Resolve implicit direct chats from the meeting roster. Reuse indexed Telegram messages and verify source versions before consuming a cached briefing.
3. Rank matching Gmail passages using participant email addresses in both keyword and embedding retrieval.
4. Extend the People and meeting editors, including translated labels, preservation of existing selections, and provenance.
5. Build both projects, exercise the database migration and integration paths in an isolated database, then open feature PRs targeting dev.

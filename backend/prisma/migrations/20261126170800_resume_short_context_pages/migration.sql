-- Older readers treated a short nonempty history page as the start of the dialog.
-- Reopen those bookmarks once. The reader now confirms exhaustion with an empty page.
UPDATE telegram_context_cursors c
SET before_id=coalesce((
      SELECT m.message_id FROM telegram_context_messages m
      WHERE (m.user_id,m.session_id,m.chat_id)=(c.user_id,c.session_id,c.chat_id)
      ORDER BY m.message_id LIMIT 1
    ), c.high_id),
    read_older=true, next_at=least(c.next_at,statement_timestamp())
WHERE c.checked AND c.high_id>0 AND c.before_id IS NULL;

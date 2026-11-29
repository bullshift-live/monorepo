-- Seek to the grant's time boundary without scanning its older chat archive.
CREATE INDEX CONCURRENTLY telegram_portrait_pending_v3
  ON telegram_context_messages(user_id,session_id,chat_id,sent_at DESC,message_id DESC)
  WHERE portrait_source_verified AND invitation_eligible AND NOT outgoing
    AND (portrait_facts IS NULL OR portrait_version IS DISTINCT FROM 3);

CREATE INDEX CONCURRENTLY telegram_portrait_unscoped_priority
  ON telegram_context_messages(user_id,session_id,chat_id,sent_at DESC,message_id DESC)
  WHERE portrait_version=3 AND NOT outgoing AND portrait_source_verified AND invitation_eligible
    AND portrait_has_unscoped_priority(portrait_facts);

CREATE INDEX CONCURRENTLY telegram_portrait_relation_review
  ON telegram_context_messages(user_id,session_id,chat_id,sent_at DESC,message_id DESC)
  WHERE portrait_version=3 AND NOT outgoing AND portrait_source_verified AND invitation_eligible
    AND portrait_needs_relation_review(portrait_facts);

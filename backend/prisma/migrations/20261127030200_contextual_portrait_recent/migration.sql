CREATE INDEX CONCURRENTLY telegram_portrait_recent_v3
  ON telegram_context_messages(user_id,portrait_person_id,sent_at DESC,message_id DESC)
  WHERE portrait_source_verified AND invitation_eligible AND NOT outgoing
    AND portrait_version=3 AND portrait_facts <> '[]'::jsonb;

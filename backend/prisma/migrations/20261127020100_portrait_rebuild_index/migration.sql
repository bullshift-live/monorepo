-- A standalone concurrent build leaves Telegram archive writers online.
CREATE INDEX CONCURRENTLY telegram_portrait_pending_v2
  ON telegram_context_messages(user_id,session_id,chat_id,message_id)
  WHERE portrait_source_verified AND invitation_eligible AND
    (portrait_facts IS NULL OR (portrait_version IS DISTINCT FROM 2 AND portrait_facts <> '[]'::jsonb));

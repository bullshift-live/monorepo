-- Archive edits probe only facts that actually cite a neighboring turn.
CREATE INDEX CONCURRENTLY telegram_portrait_context_dependents
  ON telegram_context_messages(user_id,session_id,chat_id,message_id)
  WHERE portrait_version=3 AND portrait_facts @? '$[*].context_ids';

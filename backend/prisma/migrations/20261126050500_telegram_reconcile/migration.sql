ALTER TABLE telegram_context_cursors ADD COLUMN fresh_until timestamptz;
ALTER TABLE telegram_context_messages ADD COLUMN verified_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX telegram_context_global_due ON telegram_context_cursors(next_at,user_id,session_id,chat_id);
CREATE INDEX telegram_context_verify_due ON telegram_context_messages(user_id,session_id,chat_id,verified_at,message_id);

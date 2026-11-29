CREATE TABLE telegram_personal_invitation_cursors (
  session_id uuid NOT NULL, chat_id text NOT NULL, grant_id uuid NOT NULL DEFAULT gen_random_uuid(),
  peer jsonb NOT NULL, title text NOT NULL, high_id integer NOT NULL, next_at timestamptz NOT NULL DEFAULT now(),
  lease_token uuid, failures integer NOT NULL DEFAULT 0,
  PRIMARY KEY (session_id, chat_id),
  FOREIGN KEY (session_id, chat_id) REFERENCES telegram_selected_chats(session_id, chat_id) ON DELETE CASCADE
);
CREATE INDEX telegram_personal_invitation_due ON telegram_personal_invitation_cursors(next_at);

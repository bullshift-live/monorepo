CREATE TABLE telegram_login_challenges (
  id uuid PRIMARY KEY,
  owner_id uuid REFERENCES app_users(id) ON DELETE CASCADE,
  generation integer,
  sealed bytea NOT NULL,
  password_required boolean NOT NULL DEFAULT false,
  lease uuid,
  lease_until timestamptz,
  expires_at timestamptz NOT NULL DEFAULT (now()+interval '10 minutes')
);
CREATE INDEX telegram_login_challenge_expiry ON telegram_login_challenges(expires_at);

CREATE TABLE telegram_dialog_previews (
  session_id uuid NOT NULL REFERENCES telegram_sessions(id) ON DELETE CASCADE,
  chat_id text NOT NULL,
  sealed bytea NOT NULL,
  expires_at timestamptz NOT NULL,
  PRIMARY KEY(session_id,chat_id)
);
CREATE INDEX telegram_dialog_preview_expiry ON telegram_dialog_previews(expires_at);

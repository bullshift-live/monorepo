-- Admission now returns a delay to the worker instead of sleeping in a database session.
DROP FUNCTION IF EXISTS take_telegram_api_slot();

CREATE TABLE IF NOT EXISTS telegram_dialog_read_jobs (
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL REFERENCES telegram_sessions(id) ON DELETE CASCADE,
  cursor text NOT NULL,
  due timestamptz,
  expires_at timestamptz NOT NULL,
  attempts integer NOT NULL DEFAULT 0,
  claim uuid,
  sealed bytea,
  PRIMARY KEY (session_id, cursor)
);
CREATE INDEX IF NOT EXISTS telegram_dialog_read_due ON telegram_dialog_read_jobs(due);
CREATE INDEX IF NOT EXISTS telegram_dialog_read_expiry ON telegram_dialog_read_jobs(expires_at);

ALTER TABLE telegram_sessions ADD COLUMN live_owned boolean NOT NULL DEFAULT false,
 ADD COLUMN live_failures integer NOT NULL DEFAULT 0,
 ADD COLUMN live_rpc_after timestamptz,
 ADD COLUMN live_next_at timestamptz NOT NULL DEFAULT now();
CREATE INDEX telegram_live_candidates ON telegram_sessions(live_next_at,id) WHERE revoked_at IS NULL AND app_owner_id IS NOT NULL;

ALTER TABLE openrouter_limit ADD COLUMN live_streak integer NOT NULL DEFAULT 0;

CREATE TABLE openrouter_waiters (
  id uuid PRIMARY KEY,
  live boolean NOT NULL,
  joined_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  expires_at timestamptz NOT NULL
);

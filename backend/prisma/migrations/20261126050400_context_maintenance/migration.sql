CREATE TABLE context_scan_schedule (
  id integer PRIMARY KEY CHECK (id = 1),
  next_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO context_scan_schedule(id) VALUES (1);
CREATE INDEX meetings_context_schedule_idx ON meetings(scheduled_at)
  WHERE status='draft' AND origin_key IS NULL;

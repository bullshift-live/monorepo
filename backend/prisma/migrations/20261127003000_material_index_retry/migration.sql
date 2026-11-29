ALTER TABLE meeting_materials
  ADD COLUMN index_failures integer NOT NULL DEFAULT 0,
  ADD COLUMN index_retry_at timestamptz;

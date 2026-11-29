ALTER TABLE google_connections
  ADD COLUMN live_preference_set boolean NOT NULL DEFAULT false,
  ADD COLUMN live_enabled boolean NOT NULL DEFAULT false,
  ADD COLUMN sync_status text NOT NULL DEFAULT 'idle',
  ADD COLUMN last_synced_at timestamptz,
  ADD COLUMN live_due timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN live_claim uuid,
  ADD COLUMN live_window timestamptz,
  ADD COLUMN live_page text,
  ADD COLUMN live_cursor text,
  ADD COLUMN live_reconciling boolean NOT NULL DEFAULT false;
ALTER TABLE meetings
  ADD COLUMN calendar_scheduled_at timestamptz,
  ADD COLUMN calendar_sync_issue text,
  ADD COLUMN calendar_seen_at timestamptz;
CREATE INDEX google_live_scan_due ON google_connections (live_due) WHERE live_enabled;

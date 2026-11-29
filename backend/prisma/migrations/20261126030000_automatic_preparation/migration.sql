ALTER TABLE meetings ADD COLUMN preparation_scope jsonb;
UPDATE meetings m SET preparation_scope = b.calendar_scope
FROM meeting_briefings b WHERE b.meeting_id = m.id AND b.calendar_scope IS NOT NULL;

ALTER TABLE google_connections ADD COLUMN next_preparation_scan timestamptz NOT NULL DEFAULT now();

CREATE TABLE auto_preparations (
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE ON UPDATE CASCADE,
  source text NOT NULL, account text NOT NULL DEFAULT '', external_id text NOT NULL,
  revision text NOT NULL DEFAULT '', expires_at timestamptz NOT NULL,
  status text NOT NULL DEFAULT 'queued', attempts integer NOT NULL DEFAULT 0,
  next_at timestamptz NOT NULL DEFAULT now(), claim uuid, briefing_id uuid, meeting_id uuid,
  PRIMARY KEY (user_id, source, account, external_id)
);
CREATE INDEX auto_preparations_due_idx ON auto_preparations(status, next_at);
CREATE INDEX auto_preparations_meeting_idx ON auto_preparations(meeting_id);
INSERT INTO auto_preparations (user_id, source, external_id, expires_at)
SELECT s.user_id, 'telegram', s.id::text, m.scheduled_at FROM meeting_suggestions s
JOIN meetings m ON m.id=s.meeting_id AND m.user_id=s.user_id
WHERE s.status='accepted' AND m.status='draft' AND m.scheduled_at > now()
AND NOT EXISTS (SELECT 1 FROM meeting_briefings b WHERE b.meeting_id=m.id);

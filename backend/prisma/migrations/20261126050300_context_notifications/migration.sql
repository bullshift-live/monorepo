-- The queue remains authoritative. Keep at most one pending notification per job.
CREATE TABLE context_notifications (
  user_id uuid NOT NULL, source text NOT NULL, account text NOT NULL, external_id text NOT NULL,
  event_id uuid NOT NULL DEFAULT gen_random_uuid(), due_at timestamptz NOT NULL,
  claim uuid, attempts integer NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, source, account, external_id),
  UNIQUE (event_id),
  FOREIGN KEY (user_id, source, account, external_id)
    REFERENCES auto_preparations (user_id, source, account, external_id) ON UPDATE CASCADE ON DELETE CASCADE
);
CREATE INDEX context_notifications_due_idx ON context_notifications (due_at, event_id);

CREATE FUNCTION notify_context_preparation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status IN ('queued','waiting') OR (NEW.status='done' AND NEW.next_at<NEW.expires_at) THEN
    INSERT INTO context_notifications (user_id, source, account, external_id, due_at)
      VALUES (NEW.user_id, NEW.source, NEW.account, NEW.external_id, NEW.next_at)
      ON CONFLICT (user_id, source, account, external_id) DO UPDATE
        SET event_id=excluded.event_id, due_at=excluded.due_at, claim=NULL, attempts=0;
  ELSIF TG_OP='UPDATE' AND OLD.status IN ('queued','waiting','done') THEN
    DELETE FROM context_notifications WHERE (user_id,source,account,external_id)
      = (NEW.user_id,NEW.source,NEW.account,NEW.external_id);
  END IF;
  RETURN NULL;
END;
$$;
CREATE TRIGGER context_preparation_notify AFTER INSERT OR UPDATE OF status, next_at ON auto_preparations
  FOR EACH ROW EXECUTE FUNCTION notify_context_preparation();

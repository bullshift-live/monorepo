ALTER TABLE telegram_context_cursors ADD COLUMN attachment_rescan_resume integer;

ALTER TABLE telegram_context_messages
  ADD COLUMN portrait_attachment jsonb,
  ADD COLUMN portrait_attachment_text text,
  ADD COLUMN portrait_attachment_claim uuid,
  ADD COLUMN portrait_attachment_due timestamptz,
  ADD COLUMN portrait_attachment_attempts integer NOT NULL DEFAULT 0;
CREATE INDEX telegram_portrait_attachment_queue ON telegram_context_messages(portrait_attachment_due)
  WHERE portrait_attachment_due IS NOT NULL;

CREATE FUNCTION queue_portrait_attachment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP='UPDATE' THEN
    IF NEW.portrait_attachment IS NOT DISTINCT FROM OLD.portrait_attachment
      AND NEW.portrait_source_verified=OLD.portrait_source_verified THEN RETURN NEW; END IF;
  END IF;
  NEW.portrait_attachment_text := NULL;
  NEW.portrait_attachment_claim := NULL;
  NEW.portrait_attachment_attempts := 0;
  NEW.portrait_attachment_due := CASE WHEN NEW.portrait_attachment IS NOT NULL
    AND NEW.portrait_source_verified AND NEW.sent_at >=
    (date_trunc('day',statement_timestamp() AT TIME ZONE 'UTC') - interval '29 days') AT TIME ZONE 'UTC' THEN statement_timestamp() END;
  RETURN NEW;
END $$;
CREATE TRIGGER queue_portrait_attachment BEFORE INSERT OR UPDATE OF portrait_attachment,portrait_source_verified
  ON telegram_context_messages FOR EACH ROW EXECUTE FUNCTION queue_portrait_attachment();

-- Older importers skipped captionless messages. Only attachment-aware readers
-- consume this bookmark, even during a rolling deployment.
UPDATE telegram_context_cursors SET attachment_rescan_resume=high_id, next_at=now() WHERE high_id>0;

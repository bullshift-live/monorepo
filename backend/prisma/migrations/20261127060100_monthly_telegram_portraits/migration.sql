BEGIN;

ALTER TABLE telegram_context_cursors
  ADD COLUMN portrait_monthly_due timestamptz,
  ADD COLUMN portrait_monthly_claim uuid,
  ADD COLUMN portrait_monthly_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN portrait_snapshot jsonb,
  ADD COLUMN portrait_snapshot_person_id uuid,
  ADD COLUMN portrait_valid_until timestamptz,
  ADD COLUMN portrait_refreshed_at timestamptz,
  ADD COLUMN portrait_dirty boolean NOT NULL DEFAULT false;

CREATE INDEX telegram_portrait_monthly_due ON telegram_context_cursors(portrait_monthly_due,grant_id)
  WHERE portrait_monthly_due IS NOT NULL;
CREATE INDEX telegram_portrait_month ON telegram_context_messages(user_id,session_id,chat_id,sent_at,message_id)
  WHERE portrait_source_verified AND (invitation_eligible OR portrait_attachment_text IS NOT NULL);

-- Each row of the view is a conclusion from the whole authorized conversation.
-- Keep the grant join on reads so revocation does not depend on a worker running.
CREATE OR REPLACE VIEW telegram_person_portrait_facts AS
SELECT g.user_id,g.person_id,g.grant_id,g.chat_id,(f->>'message_id')::int AS message_id,
  (f->>'sent_at')::timestamptz AS sent_at, f->>'kind' AS kind,f->>'text' AS text,
  coalesce(nullif(f->>'topic_key',''),f->>'text') AS topic_key, f->'evidence' AS evidence
FROM telegram_portrait_grants g JOIN telegram_context_cursors c USING(grant_id)
CROSS JOIN LATERAL jsonb_array_elements(c.portrait_snapshot) f
WHERE c.portrait_snapshot_person_id=g.person_id AND c.portrait_valid_until>statement_timestamp();

DROP TRIGGER wake_portrait_insert ON telegram_context_messages;
DROP TRIGGER wake_portrait_edit ON telegram_context_messages;
DROP FUNCTION wake_portrait_grant();
DROP TRIGGER invalidate_portrait_context_edit ON telegram_context_messages;
DROP TRIGGER invalidate_portrait_context_delete ON telegram_context_messages;
DROP TRIGGER retry_neighboring_portrait_insert ON telegram_context_messages;
DROP TRIGGER retry_neighboring_portrait_edit ON telegram_context_messages;
DROP TRIGGER queue_unscoped_priority ON telegram_context_messages;
DROP TRIGGER queue_relation_review ON telegram_context_messages;
DROP TRIGGER forward_legacy_portrait_wake ON telegram_context_cursors;

-- A worker from a previous release can finish during a rolling deploy. Keep
-- its obsolete queues disabled even if it attempts to reschedule its job.
CREATE FUNCTION retire_per_message_portrait_queues() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.portrait_due := NULL;
  NEW.portrait_due_v2 := NULL;
  NEW.portrait_due_v3 := NULL;
  NEW.priority_review_due := NULL;
  NEW.relation_review_due := NULL;
  NEW.portrait_claim := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER retire_per_message_portrait_queues BEFORE UPDATE OF portrait_due,portrait_due_v2,portrait_due_v3,
  priority_review_due,relation_review_due,portrait_claim ON telegram_context_cursors
  FOR EACH ROW EXECUTE FUNCTION retire_per_message_portrait_queues();

CREATE FUNCTION telegram_portrait_month_start() RETURNS timestamptz LANGUAGE sql STABLE AS $$
  SELECT (date_trunc('day',statement_timestamp() AT TIME ZONE 'UTC') - interval '29 days') AT TIME ZONE 'UTC'
$$;

CREATE FUNCTION monthly_portrait_refresh_delay(has_conclusions boolean) RETURNS interval LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE WHEN has_conclusions THEN interval '6 hours' ELSE interval '1 minute' END
$$;

CREATE FUNCTION wake_monthly_portrait() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  source telegram_context_messages%ROWTYPE;
  invalidate boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    invalidate := OLD.sent_at>=telegram_portrait_month_start() AND OLD.portrait_source_verified
      AND (OLD.invitation_eligible OR OLD.portrait_attachment_text IS NOT NULL);
  END IF;
  -- The first successful extraction adds context to the existing caption. A
  -- replacement, correction, or simultaneous change of source fields is an edit.
  IF TG_OP='UPDATE' AND OLD.portrait_attachment_text IS NULL AND NEW.portrait_attachment_text IS NOT NULL
    AND ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified,OLD.portrait_attachment)
    IS NOT DISTINCT FROM ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified,NEW.portrait_attachment)
  THEN invalidate := false; END IF;
  IF TG_OP = 'DELETE' THEN
    source := OLD;
    IF NOT invalidate THEN RETURN NULL; END IF;
  ELSE
    source := NEW;
    IF NOT invalidate AND NOT (NEW.sent_at>=telegram_portrait_month_start() AND NEW.portrait_source_verified
      AND (NEW.invitation_eligible OR NEW.portrait_attachment_text IS NOT NULL)) THEN RETURN NULL; END IF;
  END IF;

  IF invalidate THEN
    -- Every quotation and conclusion can depend on either speaker's surrounding turns.
    UPDATE telegram_context_cursors SET portrait_snapshot=NULL,portrait_snapshot_person_id=NULL,
      portrait_refreshed_at=NULL,portrait_valid_until=NULL,portrait_monthly_claim=NULL,
      portrait_monthly_attempts=0,portrait_monthly_due=statement_timestamp(),portrait_dirty=true
    WHERE (user_id,session_id,chat_id)=(source.user_id,source.session_id,source.chat_id);
  ELSE
    -- Keep a finished portrait visible while collecting new messages. During a
    -- lease the dirty bit schedules another run without cancelling active work.
    PERFORM 1 FROM telegram_context_cursors
      WHERE (user_id,session_id,chat_id)=(source.user_id,source.session_id,source.chat_id) FOR NO KEY UPDATE;
    UPDATE telegram_context_cursors SET portrait_dirty=true, portrait_monthly_due=CASE WHEN portrait_monthly_claim IS NOT NULL
      THEN portrait_monthly_due ELSE least(portrait_monthly_due, greatest(statement_timestamp(),
        portrait_refreshed_at + monthly_portrait_refresh_delay(portrait_snapshot<>'[]'::jsonb))) END
    WHERE (user_id,session_id,chat_id)=(source.user_id,source.session_id,source.chat_id) AND NOT portrait_dirty;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER wake_monthly_portrait_insert AFTER INSERT ON telegram_context_messages
  FOR EACH ROW EXECUTE FUNCTION wake_monthly_portrait();
CREATE TRIGGER wake_monthly_portrait_delete AFTER DELETE ON telegram_context_messages
  FOR EACH ROW EXECUTE FUNCTION wake_monthly_portrait();
CREATE TRIGGER wake_monthly_portrait_change AFTER UPDATE OF body,sent_at,outgoing,invitation_eligible,
  portrait_source_verified,portrait_attachment,portrait_attachment_text ON telegram_context_messages
  FOR EACH ROW WHEN (ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified,
    NEW.portrait_attachment,NEW.portrait_attachment_text) IS DISTINCT FROM
    ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified,
    OLD.portrait_attachment,OLD.portrait_attachment_text)) EXECUTE FUNCTION wake_monthly_portrait();

-- The bootstrap cutoff normally stays fixed. If the source scope changes, retire
-- both the saved snapshot and any in-flight computation in the same transaction.
CREATE FUNCTION reset_monthly_portrait_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.portrait_monthly_due := statement_timestamp();
  NEW.portrait_monthly_claim := NULL;
  NEW.portrait_monthly_attempts := 0;
  NEW.portrait_snapshot := NULL;
  NEW.portrait_snapshot_person_id := NULL;
  NEW.portrait_valid_until := NULL;
  NEW.portrait_refreshed_at := NULL;
  NEW.portrait_dirty := true;
  RETURN NEW;
END $$;
CREATE TRIGGER reset_monthly_portrait_scope BEFORE UPDATE OF portrait_since ON telegram_context_cursors
  FOR EACH ROW WHEN (OLD.portrait_since IS NOT NULL AND OLD.portrait_since IS DISTINCT FROM NEW.portrait_since)
  EXECUTE FUNCTION reset_monthly_portrait_scope();

CREATE OR REPLACE FUNCTION reset_relinked_portrait() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_context_cursors SET portrait_monthly_due=statement_timestamp(),portrait_monthly_claim=NULL,portrait_monthly_attempts=0,
    portrait_snapshot=NULL,portrait_snapshot_person_id=NULL,portrait_valid_until=NULL,portrait_refreshed_at=NULL,portrait_dirty=true
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id;
  RETURN NULL;
END $$;

-- Seeding one cursor per grant avoids expanding old per-message classifications.
-- Empty conversations finish without a model call. The previous bootstrap
-- cutoff remains on the cursor and is honored by both the portrait and media worker.
UPDATE telegram_context_cursors SET portrait_due=NULL,portrait_due_v2=NULL,portrait_due_v3=NULL,
  priority_review_due=NULL,relation_review_due=NULL,portrait_claim=NULL,portrait_monthly_due=now(),portrait_dirty=true;

COMMIT;

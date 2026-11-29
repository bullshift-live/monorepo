BEGIN;

CREATE INDEX telegram_portrait_due_v2 ON telegram_context_cursors(portrait_due_v2,grant_id)
  WHERE portrait_due_v2 IS NOT NULL;

CREATE OR REPLACE VIEW telegram_person_portrait_facts AS
SELECT g.user_id,g.person_id,g.grant_id,g.chat_id,m.message_id,m.sent_at,
  f->>'kind' AS kind,f->>'text' AS text,
  coalesce(nullif(lower(btrim(f->>'topic_key')),''),lower(btrim(f->>'text'))) AS topic_key
FROM telegram_portrait_grants g JOIN telegram_context_messages m USING(user_id,session_id,chat_id)
CROSS JOIN LATERAL jsonb_array_elements(m.portrait_facts) f
WHERE m.portrait_version=2 AND m.portrait_person_id=g.person_id AND m.portrait_source_verified AND m.invitation_eligible AND NOT m.outgoing AND m.portrait_facts <> '[]'::jsonb;

CREATE OR REPLACE FUNCTION wake_portrait_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The archive writer locks its cursor first. Share that lock before deciding that an
  -- active worker will see this message, including when an external writer inserts a row.
  PERFORM 1 FROM telegram_context_cursors
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id) FOR NO KEY UPDATE;
  UPDATE telegram_context_cursors SET portrait_due_v2=statement_timestamp()
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id) AND portrait_due_v2 IS NULL;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION reset_relinked_portrait() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_context_cursors SET portrait_due_v2=statement_timestamp(),portrait_claim=NULL,portrait_attempts=0
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id;
  UPDATE telegram_context_messages SET portrait_facts=NULL,portrait_person_id=NULL
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id AND portrait_facts IS NOT NULL;
  RETURN NULL;
END $$;

-- An archive trigger already executing its previous PL/pgSQL body can wake
-- after this transaction commits, including for a message invisible to the seed.
-- Forward that wake and keep the old queue disabled. A legacy relink revokes
-- the active lease, while a plain wake preserves a new worker's lease/deadline.
CREATE FUNCTION forward_legacy_portrait_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.portrait_claim IS NOT NULL AND NEW.portrait_claim IS NULL THEN
    NEW.portrait_due_v2 := statement_timestamp();
  ELSE
    NEW.portrait_claim := OLD.portrait_claim;
    NEW.portrait_due_v2 := coalesce(OLD.portrait_due_v2,statement_timestamp());
  END IF;
  NEW.portrait_due := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER forward_legacy_portrait_wake BEFORE UPDATE OF portrait_due ON telegram_context_cursors
  FOR EACH ROW WHEN (NEW.portrait_due IS NOT NULL) EXECUTE FUNCTION forward_legacy_portrait_wake();

-- The old binary only claims a cursor with portrait_due set. Retire that queue
-- and invalidate any in-flight token in the same transaction as the view switch.
-- Seed from selected archives even when their old workers had already gone idle.
UPDATE telegram_context_cursors c SET portrait_due=NULL,portrait_claim=NULL,portrait_attempts=0,
  portrait_due_v2=CASE WHEN EXISTS (
    SELECT 1 FROM telegram_context_messages m
    WHERE (m.user_id,m.session_id,m.chat_id)=(c.user_id,c.session_id,c.chat_id)
      AND m.portrait_source_verified AND m.invitation_eligible AND
      (m.portrait_facts IS NULL OR (m.portrait_version IS DISTINCT FROM 2 AND m.portrait_facts <> '[]'::jsonb))
  ) THEN statement_timestamp() END;

COMMIT;

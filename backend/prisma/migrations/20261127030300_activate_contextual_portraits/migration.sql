BEGIN;

CREATE INDEX telegram_portrait_due_v3 ON telegram_context_cursors(portrait_due_v3,grant_id)
  WHERE portrait_due_v3 IS NOT NULL;

CREATE OR REPLACE VIEW telegram_person_portrait_facts AS
SELECT g.user_id,g.person_id,g.grant_id,g.chat_id,m.message_id,m.sent_at,
  f->>'kind' AS kind,f->>'text' AS text,
  coalesce(nullif(lower(btrim(f->>'topic_key')),''),lower(btrim(f->>'text'))) AS topic_key
FROM telegram_portrait_grants g JOIN telegram_context_messages m USING(user_id,session_id,chat_id)
CROSS JOIN LATERAL jsonb_array_elements(m.portrait_facts) f
WHERE m.portrait_version=3 AND m.portrait_person_id=g.person_id AND m.portrait_source_verified AND m.invitation_eligible AND NOT m.outgoing AND m.portrait_facts <> '[]'::jsonb;

CREATE OR REPLACE FUNCTION wake_portrait_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The archive writer locks its cursor first. Share that lock before deciding that an
  -- active worker will see this message, including when an external writer inserts a row.
  PERFORM 1 FROM telegram_context_cursors
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id) FOR NO KEY UPDATE;
  UPDATE telegram_context_cursors SET portrait_due_v3=statement_timestamp()
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id) AND portrait_due_v3 IS NULL
      AND (portrait_since IS NULL OR NEW.sent_at >= portrait_since);
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION reset_relinked_portrait() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_context_cursors SET portrait_due_v3=statement_timestamp(),portrait_claim=NULL,portrait_attempts=0
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id;
  UPDATE telegram_context_messages SET portrait_facts=NULL,portrait_person_id=NULL
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id AND portrait_facts IS NOT NULL;
  RETURN NULL;
END $$;

-- An archive trigger already executing its previous PL/pgSQL body can wake
-- after this transaction commits, including for a message invisible to the seed.
-- Forward that wake and keep the old queue disabled. A legacy relink revokes
-- the active lease, while a plain wake preserves a new worker's lease/deadline.
CREATE OR REPLACE FUNCTION forward_legacy_portrait_wake() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.portrait_claim IS NOT NULL AND NEW.portrait_claim IS NULL THEN
    NEW.portrait_due_v3 := statement_timestamp();
  ELSE
    NEW.portrait_claim := OLD.portrait_claim;
    NEW.portrait_due_v3 := coalesce(OLD.portrait_due_v3,statement_timestamp());
  END IF;
  NEW.portrait_due := NULL;
  NEW.portrait_due_v2 := NULL;
  RETURN NEW;
END $$;
DROP TRIGGER forward_legacy_portrait_wake ON telegram_context_cursors;
CREATE TRIGGER forward_legacy_portrait_wake BEFORE UPDATE OF portrait_due,portrait_due_v2 ON telegram_context_cursors
  FOR EACH ROW WHEN (NEW.portrait_due IS NOT NULL OR NEW.portrait_due_v2 IS NOT NULL) EXECUTE FUNCTION forward_legacy_portrait_wake();

-- Older binaries claim only their own queue. Retire both previous queues
-- and invalidate any in-flight token in the same transaction as the view switch.
-- The first authorized claim freezes the configured lookback for this grant.
-- Seed cursors directly rather than scanning through a user's archived messages.
UPDATE telegram_context_cursors SET portrait_due=NULL,portrait_due_v2=NULL,portrait_claim=NULL,
  portrait_attempts=0,portrait_read_older=false,portrait_bootstrap_at=statement_timestamp(),portrait_due_v3=statement_timestamp();

COMMIT;

-- NULL means this message revision is pending. [] records a successful analysis with no facts.
ALTER TABLE telegram_context_messages ADD COLUMN portrait_facts jsonb,
  ADD COLUMN portrait_person_id uuid,
  ADD COLUMN portrait_source_verified boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT portrait_facts_array CHECK (jsonb_typeof(portrait_facts)='array');
CREATE INDEX telegram_portrait_pending ON telegram_context_messages(user_id,session_id,chat_id,message_id)
  WHERE portrait_source_verified AND invitation_eligible AND portrait_facts IS NULL;
CREATE INDEX telegram_portrait_recent ON telegram_context_messages(user_id,portrait_person_id,sent_at DESC,message_id DESC)
  WHERE portrait_source_verified AND invitation_eligible AND NOT outgoing AND portrait_facts <> '[]'::jsonb;

ALTER TABLE telegram_context_cursors ADD COLUMN portrait_due timestamptz,
  ADD COLUMN portrait_claim uuid, ADD COLUMN portrait_attempts integer NOT NULL DEFAULT 0,
  ADD COLUMN portrait_read_older boolean NOT NULL DEFAULT false;
CREATE INDEX telegram_portrait_due ON telegram_context_cursors(portrait_due,grant_id) WHERE portrait_due IS NOT NULL;

CREATE VIEW telegram_portrait_grants AS
SELECT c.grant_id,c.user_id,c.session_id,c.chat_id,i.person_id
FROM telegram_context_cursors c
JOIN telegram_selected_chats g ON (g.session_id,g.chat_id)=(c.session_id,c.chat_id)
JOIN telegram_sessions s ON s.id=c.session_id
JOIN app_users u ON u.id=c.user_id
JOIN auth_identities a ON a.user_id=c.user_id AND a.provider='telegram' AND a.subject=s.telegram_user->>'id'
JOIN people_identities i ON i.user_id=c.user_id AND i.provider='telegram' AND i.external_id=c.chat_id
WHERE s.revoked_at IS NULL AND s.expires_at>statement_timestamp() AND c.chat_id<>a.subject
  AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id));

CREATE VIEW telegram_person_portrait_facts AS
SELECT g.user_id,g.person_id,g.grant_id,g.chat_id,m.message_id,m.sent_at,
  f->>'kind' AS kind,f->>'text' AS text,
  coalesce(nullif(lower(btrim(f->>'topic_key')),''),lower(btrim(f->>'text'))) AS topic_key
FROM telegram_portrait_grants g JOIN telegram_context_messages m USING(user_id,session_id,chat_id)
CROSS JOIN LATERAL jsonb_array_elements(m.portrait_facts) f
WHERE m.portrait_person_id=g.person_id AND m.portrait_source_verified AND m.invitation_eligible AND NOT m.outgoing AND m.portrait_facts <> '[]'::jsonb;

CREATE FUNCTION reset_portrait_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.portrait_facts := NULL;
  NEW.portrait_person_id := NULL;
  RETURN NEW;
END $$;
CREATE TRIGGER reset_portrait_message BEFORE UPDATE OF body,sent_at,outgoing,invitation_eligible,portrait_source_verified
  ON telegram_context_messages FOR EACH ROW
  WHEN (ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified)
    IS DISTINCT FROM ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified))
  EXECUTE FUNCTION reset_portrait_message();

CREATE FUNCTION wake_portrait_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- The archive writer locks its cursor first. Share that lock before deciding that an
  -- active worker will see this message, including when an external writer inserts a row.
  PERFORM 1 FROM telegram_context_cursors
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id) FOR NO KEY UPDATE;
  UPDATE telegram_context_cursors SET portrait_due=statement_timestamp()
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id) AND portrait_due IS NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER wake_portrait_insert AFTER INSERT ON telegram_context_messages FOR EACH ROW
  WHEN (NEW.portrait_source_verified AND NEW.invitation_eligible) EXECUTE FUNCTION wake_portrait_grant();
CREATE TRIGGER wake_portrait_edit AFTER UPDATE OF body,sent_at,outgoing,invitation_eligible,portrait_source_verified
  ON telegram_context_messages FOR EACH ROW
  WHEN (NEW.portrait_source_verified AND NEW.invitation_eligible AND ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified)
    IS DISTINCT FROM ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified)) EXECUTE FUNCTION wake_portrait_grant();

CREATE FUNCTION reset_relinked_portrait() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_context_cursors SET portrait_due=statement_timestamp(),portrait_claim=NULL,portrait_attempts=0
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id;
  UPDATE telegram_context_messages SET portrait_facts=NULL,portrait_person_id=NULL
    WHERE user_id=NEW.user_id AND chat_id=NEW.external_id AND portrait_facts IS NOT NULL;
  RETURN NULL;
END $$;
CREATE TRIGGER reset_relinked_portrait AFTER UPDATE OF person_id ON people_identities
  FOR EACH ROW WHEN (NEW.provider='telegram' AND NEW.person_id<>OLD.person_id) EXECUTE FUNCTION reset_relinked_portrait();

UPDATE telegram_context_cursors c SET portrait_due=now()
WHERE EXISTS (SELECT 1 FROM telegram_context_messages m WHERE
  (m.user_id,m.session_id,m.chat_id)=(c.user_id,c.session_id,c.chat_id) AND m.portrait_source_verified AND m.invitation_eligible);

BEGIN;

ALTER TABLE telegram_context_messages ADD COLUMN action_reply_to_id int;

CREATE TABLE telegram_chat_action_cursors (
  grant_id uuid PRIMARY KEY REFERENCES telegram_context_cursors(grant_id) ON DELETE CASCADE,
  since timestamptz, processed_id int NOT NULL DEFAULT 0, claimed_end int,
  token uuid, due timestamptz DEFAULT now(), attempts int NOT NULL DEFAULT 0
);
CREATE INDEX telegram_chat_action_queue ON telegram_chat_action_cursors(due,grant_id) WHERE due IS NOT NULL;

-- A checkpoint covers an entire classifier input. Later updates may refer to
-- any earlier state, so corrections rewind through the most recent safe checkpoint.
CREATE TABLE telegram_chat_action_checkpoints (
  grant_id uuid NOT NULL REFERENCES telegram_chat_action_cursors(grant_id) ON DELETE CASCADE,
  end_id int NOT NULL, PRIMARY KEY(grant_id,end_id)
);
CREATE TABLE telegram_chat_action_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  grant_id uuid NOT NULL REFERENCES telegram_chat_action_cursors(grant_id) ON DELETE CASCADE,
  person_id uuid NOT NULL REFERENCES people ON DELETE CASCADE,
  origin_key text NOT NULL, created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(grant_id,person_id,origin_key), UNIQUE(grant_id,id)
);
CREATE TABLE telegram_chat_action_versions (
  grant_id uuid NOT NULL, end_id int NOT NULL, item_id uuid NOT NULL,
  kind text NOT NULL CHECK(kind IN ('agreement','commitment')),
  actor text NOT NULL CHECK(actor IN ('owner','contact','both')),
  text text NOT NULL, due_date date,
  status text NOT NULL CHECK(status IN ('open','done','cancelled')),
  status_message_id int,
  evidence jsonb NOT NULL CHECK(jsonb_typeof(evidence)='array' AND jsonb_array_length(evidence)>0),
  updated_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  PRIMARY KEY(grant_id,end_id,item_id),
  FOREIGN KEY(grant_id,end_id) REFERENCES telegram_chat_action_checkpoints ON DELETE CASCADE,
  FOREIGN KEY(grant_id,item_id) REFERENCES telegram_chat_action_items(grant_id,id) ON DELETE CASCADE
);
CREATE INDEX telegram_chat_action_latest ON telegram_chat_action_versions(item_id,end_id DESC);
CREATE TABLE telegram_chat_action_overrides (
  id uuid PRIMARY KEY REFERENCES telegram_chat_action_items ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  after_message_id int NOT NULL,
  status text NOT NULL CHECK(status IN ('open','done','cancelled'))
);

-- Freeze the point in the conversation at which a person changed the status.
-- Replaying earlier messages must see their historical conversational state.
CREATE FUNCTION date_chat_action_override() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  SELECT greatest(q.processed_id,coalesce((SELECT max(m.message_id) FROM telegram_context_messages m
    WHERE (m.user_id,m.session_id,m.chat_id)=(c.user_id,c.session_id,c.chat_id) AND m.sent_at>=q.since
      AND m.portrait_source_verified AND m.invitation_eligible AND btrim(m.body)<>''),0))
    INTO NEW.after_message_id FROM telegram_chat_action_items a JOIN telegram_chat_action_cursors q USING(grant_id)
    JOIN telegram_context_cursors c USING(grant_id) WHERE a.id=NEW.id;
  RETURN NEW;
END $$;
CREATE TRIGGER date_chat_action_override BEFORE INSERT OR UPDATE OF status ON telegram_chat_action_overrides
  FOR EACH ROW EXECUTE FUNCTION date_chat_action_override();

CREATE VIEW telegram_chat_actions AS
SELECT a.id,g.user_id,g.person_id,g.grant_id,g.chat_id,v.kind,v.actor,v.text,v.due_date,
  coalesce(o.status,v.status) AS status,sources.evidence,a.created_at,greatest(v.updated_at,o.updated_at) AS updated_at
FROM telegram_portrait_grants g JOIN telegram_chat_action_items a USING(grant_id,person_id)
JOIN LATERAL (SELECT h.* FROM telegram_chat_action_versions h WHERE h.item_id=a.id ORDER BY h.end_id DESC LIMIT 1) v ON true
JOIN LATERAL (
  SELECT jsonb_agg(ref ORDER BY (ref->>'message_id')::int,ref->>'quote') AS evidence FROM (
    SELECT DISTINCT e.ref FROM telegram_chat_action_versions h CROSS JOIN LATERAL jsonb_array_elements(h.evidence) e(ref)
    WHERE h.item_id=a.id
  ) history
) sources ON true
LEFT JOIN telegram_chat_action_overrides o ON o.id=a.id AND o.after_message_id>=coalesce(v.status_message_id,0);

CREATE FUNCTION register_chat_action_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO telegram_chat_action_cursors(grant_id) VALUES (NEW.grant_id);
  RETURN NULL;
END $$;
CREATE TRIGGER register_chat_action_cursor AFTER INSERT ON telegram_context_cursors
FOR EACH ROW EXECUTE FUNCTION register_chat_action_cursor();
INSERT INTO telegram_chat_action_cursors(grant_id) SELECT grant_id FROM telegram_context_cursors;

CREATE FUNCTION wake_chat_action_cursor() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  ref telegram_context_messages%ROWTYPE;
  q telegram_chat_action_cursors%ROWTYPE;
  previous_end int;
  boundary timestamptz;
BEGIN
  ref := CASE WHEN TG_OP='DELETE' THEN OLD ELSE NEW END;
  SELECT a.* INTO q FROM telegram_chat_action_cursors a JOIN telegram_context_cursors c USING(grant_id)
    WHERE (c.user_id,c.session_id,c.chat_id)=(ref.user_id,ref.session_id,ref.chat_id) FOR UPDATE OF a;
  IF NOT FOUND THEN RETURN NULL; END IF;
  boundary := coalesce(q.since,telegram_portrait_month_start());
  IF TG_OP <> 'INSERT' AND OLD.portrait_source_verified AND OLD.invitation_eligible AND btrim(OLD.body)<>''
    AND OLD.sent_at>=boundary THEN
    NULL; -- A previously eligible source changed or disappeared.
  ELSIF TG_OP='DELETE' OR NOT (NEW.portrait_source_verified AND NEW.invitation_eligible AND btrim(NEW.body)<>''
    AND NEW.sent_at>=boundary) THEN RETURN NULL;
  END IF;

  IF ref.message_id<=q.processed_id THEN
    SELECT coalesce(max(end_id),0) INTO previous_end FROM telegram_chat_action_checkpoints
      WHERE grant_id=q.grant_id AND end_id<ref.message_id;
    DELETE FROM telegram_chat_action_checkpoints WHERE grant_id=q.grant_id AND end_id>previous_end;
    UPDATE telegram_chat_action_cursors SET processed_id=previous_end,token=NULL,claimed_end=NULL,due=now(),attempts=0
      WHERE grant_id=q.grant_id;
  ELSIF ref.message_id<=q.claimed_end THEN
    UPDATE telegram_chat_action_cursors SET token=NULL,claimed_end=NULL,due=now(),attempts=0 WHERE grant_id=q.grant_id;
  ELSIF q.due IS NULL THEN
    UPDATE telegram_chat_action_cursors SET due=now() WHERE grant_id=q.grant_id;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER chat_action_message_insert AFTER INSERT ON telegram_context_messages
  FOR EACH ROW WHEN (NEW.portrait_source_verified AND NEW.invitation_eligible AND NEW.body<>'') EXECUTE FUNCTION wake_chat_action_cursor();
CREATE TRIGGER chat_action_message_delete AFTER DELETE ON telegram_context_messages
  FOR EACH ROW WHEN (OLD.portrait_source_verified AND OLD.invitation_eligible AND OLD.body<>'') EXECUTE FUNCTION wake_chat_action_cursor();
CREATE TRIGGER chat_action_message_edit AFTER UPDATE OF body,outgoing,sent_at,action_reply_to_id,portrait_source_verified,invitation_eligible ON telegram_context_messages
  FOR EACH ROW WHEN (ROW(OLD.body,OLD.outgoing,OLD.sent_at,OLD.action_reply_to_id,OLD.portrait_source_verified,OLD.invitation_eligible) IS DISTINCT FROM
    ROW(NEW.body,NEW.outgoing,NEW.sent_at,NEW.action_reply_to_id,NEW.portrait_source_verified,NEW.invitation_eligible)) EXECUTE FUNCTION wake_chat_action_cursor();

CREATE FUNCTION reset_chat_actions(target_grant uuid) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_chat_action_cursors SET processed_id=0,claimed_end=NULL,token=NULL,due=now(),attempts=0,since=NULL WHERE grant_id=target_grant;
  DELETE FROM telegram_chat_action_checkpoints WHERE grant_id=target_grant;
  DELETE FROM telegram_chat_action_items WHERE grant_id=target_grant;
END $$;
CREATE FUNCTION reset_chat_action_scope() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  -- Freezing the same (or wider) bootstrap limit on the first portrait run
  -- doesn't change what the action worker already has permission to read.
  IF OLD.portrait_since IS NULL AND NOT EXISTS(SELECT 1 FROM telegram_chat_action_cursors q
    WHERE q.grant_id=NEW.grant_id AND q.since<NEW.portrait_since) THEN RETURN NULL; END IF;
  PERFORM reset_chat_actions(NEW.grant_id);
  RETURN NULL;
END $$;
CREATE TRIGGER reset_chat_action_scope AFTER UPDATE OF portrait_since ON telegram_context_cursors
  FOR EACH ROW WHEN (OLD.portrait_since IS DISTINCT FROM NEW.portrait_since) EXECUTE FUNCTION reset_chat_action_scope();
CREATE FUNCTION relink_chat_actions() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM reset_chat_actions(c.grant_id) FROM telegram_context_cursors c
    WHERE c.user_id=NEW.user_id AND c.chat_id=NEW.external_id;
  RETURN NULL;
END $$;
CREATE TRIGGER relink_chat_actions AFTER UPDATE OF person_id ON people_identities FOR EACH ROW
  WHEN (NEW.provider='telegram' AND OLD.person_id<>NEW.person_id) EXECUTE FUNCTION relink_chat_actions();
COMMIT;

BEGIN;

-- A newly discovered turn can resolve an earlier empty extraction, including when
-- the boundary between archive pages fell between a topic and a reply about it.
CREATE FUNCTION refresh_portrait_neighborhood(source_row telegram_context_messages) RETURNS void LANGUAGE plpgsql AS $$
DECLARE history_since timestamptz;
BEGIN
  -- Serialize with finish even for writers which did not acquire the archive cursor themselves.
  SELECT portrait_since INTO history_since FROM telegram_context_cursors WHERE
    (user_id,session_id,chat_id)=(source_row.user_id,source_row.session_id,source_row.chat_id) FOR NO KEY UPDATE;
  IF NOT FOUND OR source_row.sent_at < history_since THEN RETURN; END IF;
  WITH nearest AS (
    (SELECT m.message_id FROM telegram_context_messages m WHERE
      (m.user_id,m.session_id,m.chat_id)=(source_row.user_id,source_row.session_id,source_row.chat_id)
      AND m.message_id BETWEEN source_row.message_id::bigint-512 AND source_row.message_id::bigint-1
      AND (history_since IS NULL OR m.sent_at>=history_since)
      AND m.sent_at BETWEEN source_row.sent_at-interval '15 minutes' AND source_row.sent_at+interval '15 minutes'
      AND m.portrait_source_verified AND m.invitation_eligible AND m.body<>''
      ORDER BY m.message_id DESC LIMIT 2)
    UNION ALL
    (SELECT m.message_id FROM telegram_context_messages m WHERE
      (m.user_id,m.session_id,m.chat_id)=(source_row.user_id,source_row.session_id,source_row.chat_id)
      AND m.message_id BETWEEN source_row.message_id::bigint+1 AND source_row.message_id::bigint+512
      AND (history_since IS NULL OR m.sent_at>=history_since)
      AND m.sent_at BETWEEN source_row.sent_at-interval '15 minutes' AND source_row.sent_at+interval '15 minutes'
      AND m.portrait_source_verified AND m.invitation_eligible AND m.body<>''
      ORDER BY m.message_id LIMIT 2)
  )
  UPDATE telegram_context_messages m SET portrait_facts=NULL,portrait_person_id=NULL
    FROM nearest WHERE (m.user_id,m.session_id,m.chat_id)=(source_row.user_id,source_row.session_id,source_row.chat_id)
      AND m.message_id=nearest.message_id AND NOT m.outgoing
      AND (m.portrait_facts='[]'::jsonb OR (m.portrait_version=3 AND m.portrait_facts @? '$[*].context_ids'));
  IF FOUND THEN
    UPDATE telegram_context_cursors SET portrait_due_v3=coalesce(portrait_due_v3,statement_timestamp())
      WHERE (user_id,session_id,chat_id)=(source_row.user_id,source_row.session_id,source_row.chat_id);
  END IF;
END $$;

CREATE FUNCTION invalidate_changed_portrait_context() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM 1 FROM telegram_context_cursors WHERE
    (user_id,session_id,chat_id)=(OLD.user_id,OLD.session_id,OLD.chat_id) FOR NO KEY UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  UPDATE telegram_context_messages m SET portrait_facts=NULL,portrait_person_id=NULL
    WHERE (m.user_id,m.session_id,m.chat_id)=(OLD.user_id,OLD.session_id,OLD.chat_id)
      AND m.message_id BETWEEN OLD.message_id::bigint-512 AND OLD.message_id::bigint+512
      AND m.portrait_version=3 AND m.portrait_facts @? '$[*].context_ids'
      AND m.portrait_facts @> jsonb_build_array(jsonb_build_object('context_ids',jsonb_build_array(OLD.message_id)));
  IF FOUND THEN
    UPDATE telegram_context_cursors SET portrait_due_v3=coalesce(portrait_due_v3,statement_timestamp())
      WHERE (user_id,session_id,chat_id)=(OLD.user_id,OLD.session_id,OLD.chat_id);
  END IF;
  -- An uncited turn may have concealed another referent. Revisit the two turns
  -- on either side of its former position when it disappears or moves in time.
  IF OLD.body<>'' AND (TG_OP='DELETE' OR NOT NEW.portrait_source_verified OR NOT NEW.invitation_eligible
      OR NEW.body='' OR NEW.sent_at IS DISTINCT FROM OLD.sent_at) THEN
    PERFORM refresh_portrait_neighborhood(OLD);
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER invalidate_portrait_context_edit AFTER UPDATE OF body,sent_at,outgoing,invitation_eligible,portrait_source_verified
  ON telegram_context_messages FOR EACH ROW
  WHEN (OLD.portrait_source_verified AND OLD.invitation_eligible AND
    ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified) IS DISTINCT FROM
    ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified))
  EXECUTE FUNCTION invalidate_changed_portrait_context();
CREATE TRIGGER invalidate_portrait_context_delete AFTER DELETE ON telegram_context_messages
  FOR EACH ROW WHEN (OLD.portrait_source_verified AND OLD.invitation_eligible)
  EXECUTE FUNCTION invalidate_changed_portrait_context();

CREATE FUNCTION retry_neighboring_portrait_targets() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM refresh_portrait_neighborhood(NEW);
  RETURN NULL;
END $$;
CREATE TRIGGER retry_neighboring_portrait_insert AFTER INSERT ON telegram_context_messages
  FOR EACH ROW WHEN (NEW.portrait_source_verified AND NEW.invitation_eligible AND NEW.body<>'')
  EXECUTE FUNCTION retry_neighboring_portrait_targets();
CREATE TRIGGER retry_neighboring_portrait_edit AFTER UPDATE OF body,sent_at,outgoing,invitation_eligible,portrait_source_verified
  ON telegram_context_messages FOR EACH ROW
  WHEN (NEW.portrait_source_verified AND NEW.invitation_eligible AND NEW.body<>'' AND
    ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified) IS DISTINCT FROM
    ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified))
  EXECUTE FUNCTION retry_neighboring_portrait_targets();
COMMIT;

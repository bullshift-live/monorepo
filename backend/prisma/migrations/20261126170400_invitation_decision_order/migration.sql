ALTER TABLE meeting_suggestions
  ADD COLUMN decision_trigger_id bigint,
  ADD COLUMN decision_writer text;

-- Existing rows only recorded the anchor and supporting message IDs.
UPDATE meeting_suggestions s
SET decision_trigger_id=greatest(s.message_id,(SELECT max(id) FROM unnest(s.evidence_ids) AS id),
      CASE WHEN s.personal_grant_id IS NOT NULL THEN s.revision END),
    decision_writer=coalesce('connection:' || s.connection_id,'grant:' || s.personal_grant_id::text);

-- Personal workers previously stored the anchor time instead of the triggering reply's time.
UPDATE meeting_suggestions s SET message_date=greatest(s.message_date,floor(extract(epoch FROM m.sent_at))::bigint)
FROM telegram_context_cursors c JOIN telegram_context_messages m USING(user_id,session_id,chat_id)
WHERE s.personal_grant_id=c.grant_id AND s.decision_trigger_id=m.message_id;

CREATE INDEX invitation_by_chat_anchor ON meeting_suggestions(user_id,chat_id,message_id);

-- For a verified revision, redact summaries of the same message visible under another active source.
CREATE FUNCTION invitation_source_active(s meeting_suggestions) RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (
    SELECT 1 FROM app_users u JOIN auth_identities a ON a.user_id=u.id AND a.provider='telegram'
    WHERE u.id=s.user_id AND (
      EXISTS (
        SELECT 1 FROM telegram_context_cursors g JOIN telegram_sessions t ON t.id=g.session_id
        WHERE g.grant_id=s.personal_grant_id AND g.user_id=u.id AND g.chat_id=s.chat_id
          AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp() AND t.telegram_user->>'id'=a.subject
          AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND t.app_owner_id=u.id)))
      OR EXISTS (
        SELECT 1 FROM telegram_business_connections b WHERE b.id=s.connection_id AND b.enabled AND b.telegram_subject=a.subject
          AND ((u.personal_telegram_enabled IS NULL AND b.id NOT LIKE 'personal:%') OR
            (u.personal_telegram_enabled AND EXISTS (
              SELECT 1 FROM telegram_selected_chats sc JOIN telegram_sessions t ON t.id=sc.session_id
              WHERE sc.chat_id=s.chat_id AND t.app_owner_id=u.id AND t.telegram_user->>'id'=a.subject
                AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
                AND (b.id NOT LIKE 'personal:%' OR EXISTS (SELECT 1 FROM telegram_personal_invitation_cursors pc
                  WHERE pc.session_id=t.id AND pc.chat_id=sc.chat_id AND b.id='personal:'||pc.grant_id::text))))))))
$$;

CREATE OR REPLACE FUNCTION track_personal_invitation_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  msg telegram_context_messages;
  grant_row telegram_context_cursors;
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible)
    IS NOT DISTINCT FROM ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible) THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN msg := OLD; ELSE msg := NEW; END IF;
  SELECT c.* INTO grant_row FROM telegram_context_cursors c JOIN telegram_sessions t ON t.id=c.session_id
    JOIN app_users u ON u.id=c.user_id JOIN auth_identities a ON a.user_id=u.id AND a.provider='telegram' AND a.subject=t.telegram_user->>'id'
    WHERE c.user_id=msg.user_id AND c.session_id=msg.session_id AND c.chat_id=msg.chat_id
      AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
      AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND t.app_owner_id=u.id));
  IF NOT FOUND THEN RETURN NULL; END IF;
  IF TG_OP <> 'INSERT' THEN
    -- Editing an early offer can change the interpretation of a later acceptance.
    -- Revisit the last surviving piece of evidence after processing the edit.
    IF TG_OP = 'UPDATE' AND msg.invitation_eligible AND current_setting('app.personal_invitation_mode',true) IS DISTINCT FROM 'rules' THEN
      INSERT INTO telegram_personal_invitation_jobs(user_id,session_id,chat_id,message_id)
        SELECT DISTINCT msg.user_id,msg.session_id,msg.chat_id,last_turn.message_id
        FROM meeting_suggestions s CROSS JOIN LATERAL (
          SELECT m.message_id FROM telegram_context_messages m
          WHERE m.user_id=msg.user_id AND m.session_id=msg.session_id AND m.chat_id=msg.chat_id
            AND m.message_id::bigint=ANY(s.evidence_ids) AND m.message_id>msg.message_id
            AND m.invitation_eligible AND m.sent_at>=grant_row.invitation_since ORDER BY m.message_id DESC LIMIT 1
        ) last_turn WHERE s.user_id=msg.user_id AND s.chat_id=msg.chat_id AND s.status='pending'
          AND (s.personal_grant_id=grant_row.grant_id OR (OLD.invitation_eligible AND OLD.sent_at>=grant_row.invitation_since
            AND invitation_source_active(s)))
          AND (s.message_id=msg.message_id OR msg.message_id::bigint=ANY(s.evidence_ids))
        ON CONFLICT DO NOTHING;
    END IF;
    UPDATE meeting_suggestions s SET status='withdrawn',title='',contact_name='',evidence_ids='{}',proposed_scheduled_at=NULL,
      decision_writer='grant:' || grant_row.grant_id::text, revision=coalesce(s.decision_trigger_id,s.message_id)
      WHERE s.user_id=msg.user_id AND s.chat_id=msg.chat_id AND s.status='pending'
          AND (s.personal_grant_id=grant_row.grant_id OR (OLD.invitation_eligible AND OLD.sent_at>=grant_row.invitation_since
            AND invitation_source_active(s)))
        AND (message_id=msg.message_id OR msg.message_id::bigint=ANY(evidence_ids));
  END IF;
  IF TG_OP <> 'DELETE' THEN
    IF msg.invitation_eligible AND msg.sent_at >= grant_row.invitation_since
      AND current_setting('app.personal_invitation_mode',true) IS DISTINCT FROM 'rules' THEN
      INSERT INTO telegram_personal_invitation_jobs(user_id,session_id,chat_id,message_id)
        VALUES(msg.user_id,msg.session_id,msg.chat_id,msg.message_id)
        ON CONFLICT(user_id,session_id,chat_id,message_id)
          DO UPDATE SET token=NULL,next_at=now(),attempts=0;
    ELSE
      DELETE FROM telegram_personal_invitation_jobs
        WHERE user_id=msg.user_id AND session_id=msg.session_id AND chat_id=msg.chat_id AND message_id=msg.message_id;
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

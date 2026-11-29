ALTER TABLE telegram_context_cursors
  ADD COLUMN invitation_since timestamptz NOT NULL DEFAULT now(),
  ADD COLUMN invitation_last_claim timestamptz;
ALTER TABLE telegram_context_messages ADD COLUMN invitation_eligible boolean NOT NULL DEFAULT false;
CREATE INDEX personal_invitation_window ON telegram_context_messages(user_id,session_id,chat_id,sent_at)
  WHERE invitation_eligible;

CREATE TABLE telegram_personal_invitation_jobs (
  user_id uuid NOT NULL,
  session_id uuid NOT NULL,
  chat_id text NOT NULL,
  message_id integer NOT NULL,
  next_at timestamptz NOT NULL DEFAULT now(),
  attempts integer NOT NULL DEFAULT 0,
  token uuid,
  PRIMARY KEY(user_id,session_id,chat_id,message_id),
  FOREIGN KEY(user_id,session_id,chat_id,message_id)
    REFERENCES telegram_context_messages(user_id,session_id,chat_id,message_id) ON DELETE CASCADE
);
CREATE INDEX personal_invitation_due ON telegram_personal_invitation_jobs(next_at);

CREATE FUNCTION track_personal_invitation_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  msg telegram_context_messages;
  grant_row telegram_context_cursors;
BEGIN
  IF TG_OP = 'UPDATE' AND ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible)
    IS NOT DISTINCT FROM ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible) THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN msg := OLD; ELSE msg := NEW; END IF;
  SELECT * INTO grant_row FROM telegram_context_cursors
    WHERE user_id=msg.user_id AND session_id=msg.session_id AND chat_id=msg.chat_id;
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
        ) last_turn WHERE s.personal_grant_id=grant_row.grant_id AND s.chat_id=msg.chat_id AND s.status='pending'
          AND (s.message_id=msg.message_id OR msg.message_id::bigint=ANY(s.evidence_ids))
        ON CONFLICT DO NOTHING;
    END IF;
    UPDATE meeting_suggestions SET status='withdrawn',title='',contact_name='',evidence_ids='{}',proposed_scheduled_at=NULL
      WHERE personal_grant_id=grant_row.grant_id AND chat_id=msg.chat_id AND status='pending'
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
CREATE TRIGGER personal_invitation_change AFTER INSERT OR DELETE OR UPDATE OF body,sent_at,outgoing,invitation_eligible
  ON telegram_context_messages FOR EACH ROW EXECUTE FUNCTION track_personal_invitation_change();

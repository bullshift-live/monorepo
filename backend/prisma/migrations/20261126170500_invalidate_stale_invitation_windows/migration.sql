-- A verified edit or removal invalidates copies in the other readers' bounded inference windows.
-- Rotate claims so inference that already read the old text cannot commit its decision.
CREATE FUNCTION invalidate_copied_invitation_turn() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  subject text;
  enabled boolean;
BEGIN
  IF NOT OLD.invitation_eligible OR (TG_OP='UPDATE' AND ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible)
    IS NOT DISTINCT FROM ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible)) THEN RETURN NULL; END IF;
  SELECT a.subject,u.personal_telegram_enabled INTO subject,enabled
    FROM telegram_context_cursors c JOIN telegram_sessions t ON t.id=c.session_id
    JOIN app_users u ON u.id=c.user_id
    JOIN auth_identities a ON a.user_id=u.id AND a.provider='telegram' AND a.subject=t.telegram_user->>'id'
    JOIN telegram_selected_chats g ON g.session_id=c.session_id AND g.chat_id=c.chat_id
    WHERE c.user_id=OLD.user_id AND c.session_id=OLD.session_id AND c.chat_id=OLD.chat_id
      AND OLD.sent_at>=c.invitation_since AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
      AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND t.app_owner_id=u.id));
  IF NOT FOUND THEN RETURN NULL; END IF;

  UPDATE telegram_invitation_messages m SET content='',processed=true,claim=gen_random_uuid(),
    message_date=greatest(m.message_date,floor(extract(epoch FROM statement_timestamp()))::bigint)
    FROM telegram_business_connections b WHERE m.connection_id=b.id AND b.enabled AND b.telegram_subject=subject
      AND m.user_id=OLD.user_id AND m.chat_id=OLD.chat_id AND m.message_id=OLD.message_id
      AND m.expires_at>statement_timestamp() AND b.id NOT LIKE 'personal:%';

  IF enabled THEN
    UPDATE telegram_personal_invitation_cursors pc SET
      dialogue=coalesce((SELECT jsonb_agg(turn ORDER BY idx) FROM jsonb_array_elements(pc.dialogue)
        WITH ORDINALITY AS turns(turn,idx) WHERE turn->>'id' <> OLD.message_id::text),'[]'::jsonb),
      lease_token=NULL,next_at=statement_timestamp()
      FROM telegram_sessions t WHERE t.id=pc.session_id AND t.app_owner_id=OLD.user_id
        AND t.telegram_user->>'id'=subject AND t.revoked_at IS NULL AND t.expires_at>statement_timestamp()
        AND pc.chat_id=OLD.chat_id AND (pc.lease_token IS NOT NULL OR
          pc.dialogue @> jsonb_build_array(jsonb_build_object('id',OLD.message_id)));
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER invalidate_copied_invitation_turn AFTER DELETE OR UPDATE OF body,sent_at,outgoing,invitation_eligible
  ON telegram_context_messages FOR EACH ROW EXECUTE FUNCTION invalidate_copied_invitation_turn();

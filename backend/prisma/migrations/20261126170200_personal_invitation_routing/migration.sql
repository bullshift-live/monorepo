-- Bind one invitation reader to the selected-chat grant. Later linking a Person
-- must not split a scheduling thread that the first reader is already following.
ALTER TABLE telegram_personal_invitation_cursors ADD COLUMN owns_invitations boolean NOT NULL DEFAULT true;

UPDATE telegram_personal_invitation_cursors pc SET owns_invitations=false
FROM telegram_sessions s
WHERE s.id=pc.session_id AND pc.dialogue='[]'::jsonb AND EXISTS (
  SELECT 1 FROM telegram_context_cursors mapped WHERE mapped.user_id=s.app_owner_id
    AND mapped.session_id=pc.session_id AND mapped.chat_id=pc.chat_id)
  AND NOT EXISTS (SELECT 1 FROM meeting_suggestions prior WHERE prior.user_id=s.app_owner_id
    AND prior.chat_id=pc.chat_id AND prior.status='pending'
    AND prior.connection_id IN ('personal:'||pc.grant_id,'personal:'||s.app_owner_id||':'||(s.telegram_user->>'id')));

CREATE FUNCTION select_personal_invitation_reader() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.owns_invitations := NOT EXISTS (
    SELECT 1 FROM telegram_context_cursors mapped JOIN telegram_sessions s ON s.id=mapped.session_id
    WHERE mapped.user_id=s.app_owner_id AND mapped.session_id=NEW.session_id AND mapped.chat_id=NEW.chat_id);
  RETURN NEW;
END $$;
CREATE TRIGGER personal_invitation_select_reader BEFORE INSERT ON telegram_personal_invitation_cursors
  FOR EACH ROW EXECUTE FUNCTION select_personal_invitation_reader();

CREATE FUNCTION transfer_personal_invitation_reader() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_personal_invitation_cursors pc SET owns_invitations=true,
    high_id=greatest(pc.high_id,OLD.high_id),next_at=clock_timestamp()
  FROM telegram_sessions s WHERE s.id=pc.session_id AND s.app_owner_id=OLD.user_id
    AND pc.session_id=OLD.session_id AND pc.chat_id=OLD.chat_id AND NOT pc.owns_invitations;
  RETURN OLD;
END $$;
CREATE TRIGGER personal_invitation_transfer_reader AFTER DELETE ON telegram_context_cursors
  FOR EACH ROW EXECUTE FUNCTION transfer_personal_invitation_reader();

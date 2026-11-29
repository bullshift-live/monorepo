-- Notifications contain only an owner ID. Subscribers re-read the authorized inbox after commit.
CREATE FUNCTION notify_suggestion_owner() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN PERFORM pg_notify('meeting_suggestion_events', NEW.user_id::text); END IF;
  IF TG_OP <> 'INSERT' THEN PERFORM pg_notify('meeting_suggestion_events', OLD.user_id::text); END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER suggestion_inbox_changed AFTER INSERT OR UPDATE OR DELETE ON meeting_suggestions
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_owner();
CREATE TRIGGER suggestion_contact_changed AFTER INSERT OR UPDATE OR DELETE ON people_identities
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_owner();
CREATE TRIGGER suggestion_identity_changed AFTER INSERT OR UPDATE OF user_id, subject, provider OR DELETE ON auth_identities
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_owner();
CREATE TRIGGER suggestion_token_changed AFTER DELETE OR UPDATE OF expires_at, token_hash, user_id ON app_sessions
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_owner();

CREATE FUNCTION notify_suggestion_preference() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('meeting_suggestion_events', NEW.id::text);
  RETURN NULL;
END $$;
CREATE TRIGGER suggestion_personal_access_changed AFTER UPDATE OF personal_telegram_enabled ON app_users
FOR EACH ROW WHEN (OLD.personal_telegram_enabled IS DISTINCT FROM NEW.personal_telegram_enabled)
EXECUTE FUNCTION notify_suggestion_preference();

CREATE FUNCTION notify_suggestion_account(owner_id uuid, subject_id text) RETURNS void LANGUAGE sql AS $$
  SELECT pg_notify('meeting_suggestion_events', affected.id::text) FROM (
    SELECT owner_id AS id WHERE owner_id IS NOT NULL
    UNION
    SELECT user_id FROM auth_identities WHERE provider='telegram' AND subject=subject_id
  ) AS affected
$$;

CREATE FUNCTION notify_suggestion_business_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN PERFORM notify_suggestion_account(NULL,NEW.telegram_subject); END IF;
  IF TG_OP <> 'INSERT' THEN PERFORM notify_suggestion_account(NULL,OLD.telegram_subject); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER suggestion_business_access_changed AFTER UPDATE OF enabled, telegram_subject ON telegram_business_connections
FOR EACH ROW WHEN ((OLD.enabled,OLD.telegram_subject) IS DISTINCT FROM (NEW.enabled,NEW.telegram_subject))
EXECUTE FUNCTION notify_suggestion_business_access();

CREATE FUNCTION notify_suggestion_session_access() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN PERFORM notify_suggestion_account(NEW.app_owner_id,NEW.telegram_user->>'id'); END IF;
  IF TG_OP <> 'INSERT' THEN PERFORM notify_suggestion_account(OLD.app_owner_id,OLD.telegram_user->>'id'); END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER suggestion_session_removed AFTER DELETE ON telegram_sessions
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_session_access();
-- Ordinary renewal of an already valid session and MTProto connection leases do not change visibility.
CREATE TRIGGER suggestion_session_access_changed AFTER UPDATE OF app_owner_id, telegram_user, revoked_at, expires_at ON telegram_sessions
FOR EACH ROW WHEN (
  (OLD.app_owner_id,OLD.telegram_user,OLD.revoked_at) IS DISTINCT FROM (NEW.app_owner_id,NEW.telegram_user,NEW.revoked_at)
  OR (OLD.expires_at > statement_timestamp()) <> (NEW.expires_at > statement_timestamp())
) EXECUTE FUNCTION notify_suggestion_session_access();

CREATE FUNCTION notify_suggestion_selected_chat() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP <> 'DELETE' THEN
    PERFORM pg_notify('meeting_suggestion_events', app_owner_id::text) FROM telegram_sessions
    WHERE id=NEW.session_id AND app_owner_id IS NOT NULL;
  END IF;
  IF TG_OP <> 'INSERT' THEN
    PERFORM pg_notify('meeting_suggestion_events', app_owner_id::text) FROM telegram_sessions
    WHERE id=OLD.session_id AND app_owner_id IS NOT NULL;
  END IF;
  RETURN NULL;
END $$;
CREATE TRIGGER suggestion_selected_chat_changed AFTER INSERT OR UPDATE OF session_id,chat_id OR DELETE ON telegram_selected_chats
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_selected_chat();
CREATE TRIGGER suggestion_invitation_grant_changed AFTER INSERT OR UPDATE OF session_id,chat_id,grant_id OR DELETE ON telegram_personal_invitation_cursors
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_selected_chat();
CREATE TRIGGER suggestion_context_grant_changed AFTER UPDATE OF session_id,chat_id,grant_id,user_id ON telegram_context_cursors
FOR EACH ROW EXECUTE FUNCTION notify_suggestion_owner();

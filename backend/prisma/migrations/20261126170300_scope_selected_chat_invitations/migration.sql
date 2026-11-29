BEGIN;
-- PR #4 installations used one synthetic connection per account. Retain only
-- suggestions attributable to the current selection and give that grant its own source.
CREATE TRIGGER forget_removed_selected_suggestion AFTER DELETE ON meeting_suggestions
  FOR EACH ROW WHEN (OLD.connection_id LIKE 'personal:%' AND OLD.status='accepted')
  EXECUTE FUNCTION forget_personal_suggestion();

CREATE TEMP TABLE invitation_source_upgrade ON COMMIT DROP AS
  SELECT s.id, 'personal:' || pc.grant_id::text AS new_source, b.telegram_subject
    FROM meeting_suggestions s JOIN telegram_business_connections b ON b.id=s.connection_id
    JOIN telegram_sessions t ON t.app_owner_id=s.user_id AND t.telegram_user->>'id'=b.telegram_subject
    JOIN telegram_personal_invitation_cursors pc ON pc.session_id=t.id AND pc.chat_id=s.chat_id
    JOIN telegram_selected_chats g ON g.session_id=t.id AND g.chat_id=s.chat_id
    JOIN auth_identities i ON i.user_id=s.user_id AND i.provider='telegram' AND i.subject=b.telegram_subject
    JOIN app_users u ON u.id=s.user_id AND u.personal_telegram_enabled
    WHERE b.id='personal:' || s.user_id::text || ':' || b.telegram_subject AND b.enabled
      AND t.revoked_at IS NULL AND t.expires_at>now() AND s.message_date>=ceil(extract(epoch FROM g.created_at));

INSERT INTO telegram_business_connections(id,telegram_subject,enabled,revision)
  SELECT DISTINCT new_source,telegram_subject,true,0 FROM invitation_source_upgrade ON CONFLICT DO NOTHING;
UPDATE meeting_suggestions s SET connection_id=m.new_source FROM invitation_source_upgrade m WHERE m.id=s.id;
DELETE FROM telegram_business_connections WHERE id LIKE 'personal:%:%';

CREATE FUNCTION forget_selected_invitation_source() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM telegram_business_connections WHERE id='personal:' || OLD.grant_id::text;
  RETURN NULL;
END $$;
CREATE TRIGGER forget_selected_invitation_source AFTER DELETE ON telegram_personal_invitation_cursors
  FOR EACH ROW EXECUTE FUNCTION forget_selected_invitation_source();
COMMIT;

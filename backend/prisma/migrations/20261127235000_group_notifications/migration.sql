CREATE TABLE telegram_group_notification_messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  session_id uuid NOT NULL, chat_id text NOT NULL, grant_id uuid NOT NULL, message_id integer NOT NULL,
  sender_id text, sender_name text, outgoing boolean NOT NULL, body text NOT NULL, voice_document_id text,
  sent_at timestamptz NOT NULL, dismissed boolean NOT NULL DEFAULT false,
  draft_id uuid, random_id bigint, approved_text text, sent boolean NOT NULL DEFAULT false,
  UNIQUE(grant_id,message_id),
  FOREIGN KEY(session_id,chat_id) REFERENCES telegram_personal_invitation_cursors(session_id,chat_id) ON DELETE CASCADE
);
CREATE INDEX telegram_group_notification_unread ON telegram_group_notification_messages(grant_id,sent_at)
WHERE NOT dismissed AND NOT outgoing;

CREATE VIEW telegram_active_group_notification_messages AS
SELECT n.*, u.id AS user_id, c.peer, c.title, u.preferences->>'language' AS language
FROM telegram_group_notification_messages n
JOIN telegram_personal_invitation_cursors c USING(session_id,chat_id,grant_id)
JOIN telegram_sessions s ON s.id=c.session_id
JOIN app_users u ON u.id=s.app_owner_id
WHERE c.peer->>'kind' IN ('chat','channel') AND s.revoked_at IS NULL AND s.expires_at>now()
  AND u.personal_telegram_enabled AND EXISTS (SELECT 1 FROM auth_identities a
    WHERE a.user_id=u.id AND a.provider='telegram' AND a.subject=s.telegram_user->>'id');

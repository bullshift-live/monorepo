CREATE TABLE meeting_telegram_chats (
  meeting_id uuid NOT NULL REFERENCES meetings(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  chat_id text NOT NULL,
  PRIMARY KEY(meeting_id, session_id, chat_id),
  FOREIGN KEY(session_id,chat_id) REFERENCES telegram_selected_chats(session_id,chat_id) ON DELETE CASCADE
);

CREATE INDEX meeting_telegram_chats_grant ON meeting_telegram_chats(session_id,chat_id);

CREATE VIEW meeting_telegram_evidence AS
SELECT m.id AS meeting_id, m.user_id, e.grant_id, e.message_id, e.title, e.occurred_at, e.body, NULL::text AS url
FROM knowledge_telegram_evidence e
JOIN telegram_context_cursors c USING(grant_id)
JOIN meetings m ON m.user_id=e.user_id
WHERE EXISTS (SELECT FROM meeting_telegram_chats x WHERE x.meeting_id=m.id AND (x.session_id,x.chat_id)=(c.session_id,c.chat_id))
OR ((m.person_id=e.person_id OR EXISTS(SELECT FROM meeting_participants p WHERE p.meeting_id=m.id AND p.person_id=e.person_id))
  AND (m.preparation_scope IS NULL OR (m.preparation_scope->'people') ? e.person_id::text AND
    (m.preparation_scope->'telegram') ? ('telegram:'||e.person_id::text||':'||c.chat_id))
  AND (m.preparation_scope IS NOT NULL OR EXISTS (SELECT FROM meeting_briefings b WHERE b.meeting_id=m.id AND b.calendar_scope IS NOT NULL)
    OR (coalesce(m.origin_key,'') NOT LIKE 'google:%'
      AND NOT EXISTS (SELECT FROM auto_preparations a WHERE a.meeting_id=m.id)
      AND NOT EXISTS (SELECT FROM calendar_publications cp WHERE cp.meeting_id=m.id)))
  AND NOT EXISTS(SELECT FROM meeting_briefings b WHERE b.meeting_id=m.id AND b.calendar_scope IS NOT NULL AND
    NOT ((b.calendar_scope->'people') ? e.person_id::text AND (b.calendar_scope->'telegram') ? ('telegram:'||e.person_id::text||':'||c.chat_id))))
UNION ALL
SELECT m.id,m.user_id,n.grant_id,n.message_id,n.title,n.sent_at,n.body,
  CASE WHEN n.chat_id ~ '^-100[1-9][0-9]*$' THEN 'https://t.me/c/'||substr(n.chat_id,5)||'/'||n.message_id END
FROM meeting_telegram_chats x JOIN meetings m ON m.id=x.meeting_id
JOIN telegram_active_group_notification_messages n ON n.user_id=m.user_id AND (n.session_id,n.chat_id)=(x.session_id,x.chat_id)
WHERE btrim(n.body)<>'';

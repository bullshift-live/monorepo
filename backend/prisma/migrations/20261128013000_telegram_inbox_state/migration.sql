ALTER TABLE telegram_selected_chats
  ADD COLUMN inbox_read_max integer NOT NULL DEFAULT 0,
  ADD COLUMN inbox_replied_ids integer[] NOT NULL DEFAULT '{}',
  ADD COLUMN inbox_check_after timestamptz;

CREATE OR REPLACE VIEW telegram_reply_notification_sources AS
SELECT n.id,g.user_id,n.grant_id,n.message_id,g.person_id,p.name,
 m.body AS text,m.sent_at,
 encode(sha256(convert_to(m.body,'UTF8') || CASE WHEN m.voice_document_id IS NULL THEN ''::bytea
 ELSE decode('00','hex') || convert_to(m.voice_document_id,'UTF8') END),'hex') AS revision,
 n.dismissed,n.created_at
FROM telegram_glasses_notifications n JOIN telegram_portrait_grants g USING(grant_id)
JOIN telegram_selected_chats sc ON (sc.session_id,sc.chat_id)=(g.session_id,g.chat_id)
JOIN people p ON p.user_id=g.user_id AND p.id=g.person_id
JOIN telegram_context_messages m ON (m.user_id,m.session_id,m.chat_id,m.message_id)=(g.user_id,g.session_id,g.chat_id,n.message_id)
WHERE n.message_id>sc.inbox_read_max AND NOT (n.message_id=ANY(sc.inbox_replied_ids)) AND NOT m.outgoing AND m.invitation_eligible AND (m.portrait_source_verified OR m.voice_document_id IS NOT NULL) AND btrim(m.body)<>''
UNION ALL SELECT id,user_id,grant_id,message_id,NULL::uuid,concat_ws(' · ',title,coalesce(nullif(sender_name,''),sender_id)),
 body,sent_at,encode(sha256(convert_to(body,'UTF8')),'hex'),dismissed,sent_at
 FROM telegram_active_group_notification_messages n WHERE NOT outgoing
 AND EXISTS (SELECT FROM telegram_selected_chats sc WHERE (sc.session_id,sc.chat_id)=(n.session_id,n.chat_id)
 AND n.message_id>sc.inbox_read_max AND NOT (n.message_id=ANY(sc.inbox_replied_ids)));

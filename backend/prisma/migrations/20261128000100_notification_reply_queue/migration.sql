CREATE VIEW telegram_reply_notification_sources AS
SELECT n.id,g.user_id,n.grant_id,n.message_id,g.person_id,p.name,
 m.body AS text,m.sent_at,
 encode(sha256(convert_to(m.body,'UTF8') || CASE WHEN m.voice_document_id IS NULL THEN ''::bytea
 ELSE decode('00','hex') || convert_to(m.voice_document_id,'UTF8') END),'hex') AS revision,
 n.dismissed,n.created_at
FROM telegram_glasses_notifications n JOIN telegram_portrait_grants g USING(grant_id)
JOIN people p ON p.user_id=g.user_id AND p.id=g.person_id
JOIN telegram_context_messages m ON (m.user_id,m.session_id,m.chat_id,m.message_id)=(g.user_id,g.session_id,g.chat_id,n.message_id)
WHERE NOT m.outgoing AND m.invitation_eligible AND (m.portrait_source_verified OR m.voice_document_id IS NOT NULL) AND btrim(m.body)<>''
UNION ALL SELECT id,user_id,grant_id,message_id,NULL::uuid,concat_ws(' · ',title,coalesce(nullif(sender_name,''),sender_id)),
 body,sent_at,encode(sha256(convert_to(body,'UTF8')),'hex'),dismissed,sent_at
 FROM telegram_active_group_notification_messages WHERE NOT outgoing;

CREATE TABLE telegram_notification_reply_jobs (
 id uuid PRIMARY KEY, private_id uuid REFERENCES telegram_glasses_notifications(id) ON DELETE CASCADE,
 group_id uuid REFERENCES telegram_group_notification_messages(id) ON DELETE CASCADE,
 CHECK(num_nonnulls(private_id,group_id)=1 AND id=coalesce(private_id,group_id)),
 person_id uuid, revision text NOT NULL, due timestamptz DEFAULT now(), token uuid, attempts integer NOT NULL DEFAULT 0, result jsonb
);
CREATE INDEX telegram_notification_reply_due ON telegram_notification_reply_jobs(due) WHERE due IS NOT NULL;

CREATE FUNCTION queue_notification_replies(notification uuid) RETURNS void LANGUAGE sql AS $$
 INSERT INTO telegram_notification_reply_jobs(id,private_id,group_id,person_id,revision)
 SELECT id,CASE WHEN person_id IS NOT NULL THEN id END,CASE WHEN person_id IS NULL THEN id END,person_id,revision
 FROM telegram_reply_notification_sources WHERE id=notification AND NOT dismissed
 ON CONFLICT(id) DO UPDATE SET person_id=excluded.person_id,revision=excluded.revision,result=NULL,due=now(),token=NULL,attempts=0
 WHERE telegram_notification_reply_jobs.revision<>excluded.revision OR telegram_notification_reply_jobs.person_id IS DISTINCT FROM excluded.person_id;
$$;
CREATE FUNCTION queue_new_notification_replies() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN PERFORM queue_notification_replies(NEW.id); RETURN NULL; END $$;
CREATE TRIGGER prepare_notification_replies AFTER INSERT ON telegram_glasses_notifications FOR EACH ROW EXECUTE FUNCTION queue_new_notification_replies();
CREATE TRIGGER prepare_group_replies AFTER INSERT ON telegram_group_notification_messages FOR EACH ROW WHEN (NOT NEW.outgoing) EXECUTE FUNCTION queue_new_notification_replies();
CREATE FUNCTION queue_changed_notification_replies() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE n uuid;
BEGIN
 SELECT g.id INTO n FROM telegram_glasses_notifications g JOIN telegram_context_cursors c USING(grant_id)
 WHERE (c.session_id,c.chat_id,g.message_id)=(NEW.session_id,NEW.chat_id,NEW.message_id);
 IF FOUND THEN PERFORM queue_notification_replies(n); END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER prepare_changed_replies AFTER UPDATE OF body,voice_document_id,portrait_source_verified,invitation_eligible ON telegram_context_messages
FOR EACH ROW WHEN (ROW(OLD.body,OLD.voice_document_id,OLD.portrait_source_verified,OLD.invitation_eligible)
 IS DISTINCT FROM ROW(NEW.body,NEW.voice_document_id,NEW.portrait_source_verified,NEW.invitation_eligible))
EXECUTE FUNCTION queue_changed_notification_replies();

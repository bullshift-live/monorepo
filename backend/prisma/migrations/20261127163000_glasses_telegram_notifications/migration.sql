BEGIN;
CREATE TABLE telegram_glasses_notifications (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 grant_id uuid NOT NULL REFERENCES telegram_context_cursors(grant_id) ON DELETE CASCADE,
 message_id integer NOT NULL, dismissed boolean NOT NULL DEFAULT false,
 created_at timestamptz NOT NULL DEFAULT now(), UNIQUE(grant_id,message_id)
);
CREATE INDEX telegram_glasses_unread ON telegram_glasses_notifications(grant_id,created_at) WHERE NOT dismissed;
CREATE FUNCTION notify_glasses_telegram_message() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 IF TG_OP='DELETE' THEN
   DELETE FROM telegram_glasses_notifications n USING telegram_context_cursors c
   WHERE n.grant_id=c.grant_id AND (c.session_id,c.chat_id)=(OLD.session_id,OLD.chat_id) AND n.message_id=OLD.message_id;
 -- Reserve the incoming ID before the cursor advances. The API checks source
 -- verification and content at read time, including later voice transcription.
 ELSIF NOT NEW.outgoing THEN
   INSERT INTO telegram_glasses_notifications(grant_id,message_id)
   SELECT grant_id,NEW.message_id FROM telegram_context_cursors c WHERE c.session_id=NEW.session_id AND c.chat_id=NEW.chat_id
     AND c.checked AND NEW.message_id>c.high_id AND NEW.sent_at>=date_trunc('second',c.portrait_bootstrap_at)
   ON CONFLICT DO NOTHING;
 END IF;
 RETURN NULL;
END $$;
CREATE TRIGGER glasses_incoming AFTER INSERT OR DELETE ON telegram_context_messages
 FOR EACH ROW EXECUTE FUNCTION notify_glasses_telegram_message();

COMMIT;

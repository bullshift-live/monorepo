CREATE TABLE telegram_selected_enrollments (
  session_id uuid NOT NULL,
  chat_id text NOT NULL,
  next_at timestamptz,
  token uuid,
  attempts integer NOT NULL DEFAULT 0,
  before_id integer,
  dialog_cursor text,
  person_id uuid,
  PRIMARY KEY (session_id, chat_id),
  FOREIGN KEY (session_id, chat_id) REFERENCES telegram_selected_chats(session_id, chat_id) ON DELETE CASCADE
);
CREATE INDEX selected_enrollment_due ON telegram_selected_enrollments(next_at) WHERE next_at IS NOT NULL;

CREATE FUNCTION enqueue_selected_enrollment() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO telegram_selected_enrollments(session_id,chat_id,next_at)
    VALUES(NEW.session_id,NEW.chat_id,now()) ON CONFLICT DO NOTHING;
  RETURN NEW;
END $$;
CREATE TRIGGER enqueue_selected_enrollment AFTER INSERT ON telegram_selected_chats
  FOR EACH ROW WHEN (NEW.chat_id ~ '^[1-9][0-9]*$') EXECUTE FUNCTION enqueue_selected_enrollment();
INSERT INTO telegram_selected_enrollments(session_id,chat_id,next_at)
  SELECT session_id,chat_id,now() FROM telegram_selected_chats WHERE chat_id ~ '^[1-9][0-9]*$'
  ON CONFLICT DO NOTHING;

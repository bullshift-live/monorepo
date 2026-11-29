CREATE FUNCTION notify_assistant_session_event() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('assistant_session_events', NEW.session_id::text);
  RETURN NULL;
END
$$;

CREATE TRIGGER assistant_event_notification AFTER INSERT ON assistant_events
FOR EACH ROW EXECUTE FUNCTION notify_assistant_session_event();

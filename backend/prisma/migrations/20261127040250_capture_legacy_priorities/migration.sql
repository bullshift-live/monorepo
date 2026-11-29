-- Older workers may still complete an ordinary in-flight extraction. They only
-- read portrait_due_v3. Their release must not consume the new review signal.
CREATE FUNCTION queue_unscoped_priority() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  UPDATE telegram_context_cursors SET priority_review_due=statement_timestamp()
    WHERE (user_id,session_id,chat_id)=(NEW.user_id,NEW.session_id,NEW.chat_id)
      AND priority_review_due IS NULL AND (portrait_since IS NULL OR NEW.sent_at>=portrait_since);
  RETURN NULL;
END $$;

CREATE TRIGGER queue_unscoped_priority AFTER INSERT OR UPDATE OF portrait_version,portrait_facts ON telegram_context_messages
  FOR EACH ROW WHEN (NEW.portrait_version=3 AND NEW.portrait_source_verified AND NEW.invitation_eligible AND NOT NEW.outgoing
    AND portrait_has_unscoped_priority(NEW.portrait_facts)) EXECUTE FUNCTION queue_unscoped_priority();

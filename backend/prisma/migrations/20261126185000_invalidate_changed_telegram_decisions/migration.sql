-- Removing the old briefing wakes the existing automatic preparation scanner.
-- Ignore routine updates to verified_at and the portrait extraction bookkeeping.
CREATE FUNCTION invalidate_telegram_decision_briefings() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM meeting_briefings b USING meeting_knowledge_sources s, knowledge_items k, telegram_context_cursors c
    WHERE c.user_id=OLD.user_id AND c.session_id=OLD.session_id AND c.chat_id=OLD.chat_id
      AND k.telegram_grant_id=c.grant_id AND k.telegram_message_id=OLD.message_id
      AND s.item_id=k.id AND b.meeting_id=s.meeting_id AND b.status IN ('ready','processing');
  RETURN NULL;
END $$;

CREATE TRIGGER invalidate_changed_telegram_decision
  AFTER UPDATE OF body,sent_at,outgoing,invitation_eligible,portrait_source_verified ON telegram_context_messages
  FOR EACH ROW WHEN (ROW(OLD.body,OLD.sent_at,OLD.outgoing,OLD.invitation_eligible,OLD.portrait_source_verified)
    IS DISTINCT FROM ROW(NEW.body,NEW.sent_at,NEW.outgoing,NEW.invitation_eligible,NEW.portrait_source_verified))
  EXECUTE FUNCTION invalidate_telegram_decision_briefings();
CREATE TRIGGER invalidate_deleted_telegram_decision AFTER DELETE ON telegram_context_messages
  FOR EACH ROW EXECUTE FUNCTION invalidate_telegram_decision_briefings();

-- ON DELETE SET NULL on the decision also covers deletion of its entire chat grant.
CREATE FUNCTION invalidate_revoked_decision_grant() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM meeting_briefings b USING meeting_knowledge_sources s
    WHERE s.item_id=OLD.id AND b.meeting_id=s.meeting_id AND b.status IN ('ready','processing');
  RETURN NULL;
END $$;
CREATE TRIGGER invalidate_revoked_decision_grant AFTER UPDATE OF telegram_grant_id ON knowledge_items
  FOR EACH ROW WHEN (OLD.telegram_grant_id IS NOT NULL AND OLD.telegram_grant_id IS DISTINCT FROM NEW.telegram_grant_id)
  EXECUTE FUNCTION invalidate_revoked_decision_grant();

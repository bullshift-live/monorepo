ALTER TABLE telegram_context_cursors ADD UNIQUE (grant_id);
ALTER TABLE meeting_suggestions
  ALTER COLUMN connection_id DROP NOT NULL,
  ADD COLUMN personal_grant_id uuid REFERENCES telegram_context_cursors(grant_id) ON DELETE CASCADE,
  ADD CONSTRAINT suggestion_has_one_source CHECK (num_nonnulls(connection_id, personal_grant_id) = 1),
  ADD UNIQUE (personal_grant_id, chat_id, message_id);

-- A removed grant deletes its invitation. Keep the accepted meeting, detach its private history.
CREATE FUNCTION forget_personal_suggestion() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM auto_preparations WHERE user_id=OLD.user_id AND source='telegram' AND external_id=OLD.id::text;
  DELETE FROM meeting_materials WHERE meeting_id=OLD.meeting_id
    AND origin_key='telegram:' || OLD.accepted_person_id::text || ':' || OLD.chat_id;
  IF FOUND THEN
    DELETE FROM meeting_briefings WHERE meeting_id=OLD.meeting_id;
  END IF;
  RETURN NULL;
END $$;

CREATE TRIGGER forget_removed_personal_suggestion AFTER DELETE ON meeting_suggestions
  FOR EACH ROW WHEN (OLD.personal_grant_id IS NOT NULL AND OLD.status='accepted')
  EXECUTE FUNCTION forget_personal_suggestion();

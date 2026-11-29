-- Existing notes are snapshots. Only a new authorized import can bind one to an archive.
ALTER TABLE meeting_materials ADD COLUMN telegram_grant_id uuid
  REFERENCES telegram_context_cursors(grant_id) ON DELETE SET NULL;
CREATE INDEX meeting_material_telegram_grant ON meeting_materials(telegram_grant_id)
  WHERE telegram_grant_id IS NOT NULL;

-- A briefing may cite an archive message that is absent from the retained note.
CREATE FUNCTION invalidate_archive_briefing() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM meeting_briefings WHERE meeting_id=OLD.meeting_id;
  RETURN NULL;
END $$;
CREATE TRIGGER invalidate_archive_briefing AFTER UPDATE OF telegram_grant_id ON meeting_materials
  FOR EACH ROW WHEN (OLD.telegram_grant_id IS NOT NULL AND OLD.telegram_grant_id IS DISTINCT FROM NEW.telegram_grant_id)
  EXECUTE FUNCTION invalidate_archive_briefing();

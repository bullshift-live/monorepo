ALTER TABLE meeting_reports
    ADD COLUMN behavior_saved_notes jsonb NOT NULL DEFAULT '{}',
    ADD CONSTRAINT meeting_reports_behavior_notes_object CHECK (jsonb_typeof(behavior_saved_notes) = 'object');

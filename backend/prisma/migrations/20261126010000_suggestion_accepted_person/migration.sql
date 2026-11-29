ALTER TABLE meeting_suggestions ADD COLUMN accepted_person_id uuid REFERENCES people(id) ON DELETE SET NULL;

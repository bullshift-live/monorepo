ALTER TABLE meetings ADD COLUMN request_id UUID;
CREATE UNIQUE INDEX meetings_user_id_request_id_key ON meetings(user_id, request_id);

ALTER TABLE meeting_materials ADD COLUMN request_id UUID;
CREATE UNIQUE INDEX meeting_materials_meeting_id_request_id_key ON meeting_materials(meeting_id, request_id);

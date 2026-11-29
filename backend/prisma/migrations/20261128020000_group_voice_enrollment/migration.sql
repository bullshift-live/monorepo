ALTER TABLE telegram_group_notification_messages
  ADD COLUMN voice_enrollment_due timestamptz DEFAULT now(),
  ADD COLUMN voice_enrollment_token uuid,
  ADD COLUMN voice_enrollment_sample jsonb,
  ADD COLUMN voice_enrollment_person uuid REFERENCES people(id) ON DELETE SET NULL;
CREATE INDEX group_voice_enrollment_due ON telegram_group_notification_messages(voice_enrollment_due)
  WHERE voice_document_id IS NOT NULL AND NOT outgoing AND sender_id IS NOT NULL AND voice_enrollment_due IS NOT NULL;
CREATE INDEX group_voice_enrollment_samples ON telegram_group_notification_messages(grant_id,sender_id,message_id DESC)
  WHERE voice_enrollment_sample IS NOT NULL;

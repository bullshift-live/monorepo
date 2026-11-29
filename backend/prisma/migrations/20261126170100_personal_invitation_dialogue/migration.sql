ALTER TABLE telegram_personal_invitation_cursors
  ADD COLUMN dialogue jsonb NOT NULL DEFAULT '[]',
  ADD COLUMN dialogue_expires_at timestamptz;
CREATE INDEX telegram_personal_invitation_dialogue_expiry
  ON telegram_personal_invitation_cursors(dialogue_expires_at);

ALTER TABLE meeting_suggestions
    ADD COLUMN proposed_scheduled_at timestamptz(3),
    ADD COLUMN accepted_scheduled_at timestamptz(3);

ALTER TABLE telegram_invitation_messages ADD COLUMN sent_at bigint;

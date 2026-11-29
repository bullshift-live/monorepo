ALTER TABLE "GmailMessage"
  ADD COLUMN "meetingScanDue" timestamptz;
CREATE INDEX "GmailMessage_meetingScanDue_idx" ON "GmailMessage" ("meetingScanDue");

ALTER TABLE meeting_suggestions
  DROP CONSTRAINT suggestion_has_one_source,
  ADD COLUMN gmail_mailbox_id uuid REFERENCES "GmailMailbox"(id) ON DELETE CASCADE,
  ADD COLUMN gmail_message_id text,
  ADD CONSTRAINT suggestion_has_one_source CHECK (
    num_nonnulls(connection_id, personal_grant_id, gmail_mailbox_id) = 1
    AND ((gmail_mailbox_id IS NULL) = (gmail_message_id IS NULL))
  ),
  ADD UNIQUE (gmail_mailbox_id, gmail_message_id);

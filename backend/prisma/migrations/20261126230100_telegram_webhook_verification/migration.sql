CREATE TABLE telegram_context_verifications (
  grant_id uuid NOT NULL REFERENCES telegram_context_cursors(grant_id) ON DELETE CASCADE ON UPDATE CASCADE,
  message_id integer NOT NULL,
  generation bigint NOT NULL,
  PRIMARY KEY (grant_id, message_id)
);

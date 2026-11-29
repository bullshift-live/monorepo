CREATE TABLE telegram_reply_drafts (
  id uuid PRIMARY KEY,
  grant_id uuid NOT NULL REFERENCES telegram_context_cursors(grant_id) ON DELETE CASCADE,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  message_id integer NOT NULL,
  source_digest text NOT NULL,
  text text NOT NULL,
  random_id bigint NOT NULL UNIQUE,
  dispatch_started boolean NOT NULL DEFAULT false,
  sent boolean NOT NULL DEFAULT false,
  UNIQUE(grant_id,person_id,message_id),
  CHECK (NOT sent OR dispatch_started)
);

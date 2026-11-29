CREATE TABLE telegram_invitation_messages (
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    connection_id text NOT NULL REFERENCES telegram_business_connections(id) ON DELETE CASCADE,
    chat_id text NOT NULL,
    message_id bigint NOT NULL,
    message_date bigint NOT NULL,
    revision bigint NOT NULL,
    speaker text NOT NULL,
    content text NOT NULL,
    expires_at timestamptz NOT NULL,
    processed boolean NOT NULL DEFAULT false,
    claim uuid NOT NULL,
    claimed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (user_id, connection_id, chat_id, message_id)
);
CREATE INDEX invitation_context_expiry ON telegram_invitation_messages(expires_at);
ALTER TABLE meeting_suggestions ADD COLUMN evidence_ids bigint[] NOT NULL DEFAULT '{}';

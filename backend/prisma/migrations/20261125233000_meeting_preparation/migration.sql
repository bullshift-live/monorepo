ALTER TABLE meetings ADD COLUMN origin_key text;
CREATE UNIQUE INDEX meetings_origin_key ON meetings(user_id, origin_key);
ALTER TABLE meeting_materials ADD COLUMN origin_key text;
CREATE UNIQUE INDEX materials_origin_key ON meeting_materials(meeting_id, origin_key);

ALTER TABLE people ADD CONSTRAINT people_id_owner UNIQUE (id, user_id);
CREATE TABLE people_identities (
    user_id uuid NOT NULL,
    provider text NOT NULL,
    external_id text NOT NULL,
    person_id uuid NOT NULL,
    PRIMARY KEY (user_id, provider, external_id),
    FOREIGN KEY (person_id, user_id) REFERENCES people(id, user_id) ON DELETE CASCADE
);
CREATE INDEX people_identity_person ON people_identities(person_id);
CREATE UNIQUE INDEX people_one_telegram_contact ON people_identities(person_id) WHERE provider='telegram';

CREATE TABLE telegram_business_connections (
    id text PRIMARY KEY,
    telegram_subject text NOT NULL,
    enabled boolean NOT NULL,
    revision bigint NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE meeting_suggestions (
    id uuid PRIMARY KEY,
    user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
    connection_id text NOT NULL REFERENCES telegram_business_connections(id) ON DELETE CASCADE,
    chat_id text NOT NULL,
    message_id bigint NOT NULL,
    message_date bigint NOT NULL,
    revision bigint NOT NULL,
    contact_name text NOT NULL,
    title text NOT NULL,
    status text NOT NULL DEFAULT 'pending',
    meeting_id uuid REFERENCES meetings(id) ON DELETE SET NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE(connection_id, chat_id, message_id)
);
CREATE INDEX suggestion_inbox ON meeting_suggestions(user_id, status, created_at);

ALTER TABLE meetings ADD CONSTRAINT meetings_id_owner UNIQUE (id, user_id);
CREATE TABLE calendar_publications (
    meeting_id uuid PRIMARY KEY,
    user_id uuid NOT NULL,
    google_sub text NOT NULL,
    published_at timestamptz,
    event_id text NOT NULL,
    CONSTRAINT calendar_publications_meeting_owner UNIQUE(meeting_id, user_id),
    CONSTRAINT calendar_publications_owner_event UNIQUE(user_id, google_sub, event_id),
    FOREIGN KEY (meeting_id, user_id) REFERENCES meetings(id, user_id) ON DELETE CASCADE
);

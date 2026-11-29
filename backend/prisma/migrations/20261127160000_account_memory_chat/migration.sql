CREATE TABLE memory_threads (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  person_id uuid,
  title text NOT NULL,
  updated_at timestamptz(6) NOT NULL DEFAULT now(),
  lease uuid,
  lease_until timestamptz(6),
  FOREIGN KEY (person_id, user_id) REFERENCES people(id, user_id) ON DELETE CASCADE
);
CREATE INDEX memory_thread_owner_scope ON memory_threads (user_id, person_id, updated_at DESC);
CREATE TABLE memory_turns (
  seq bigserial PRIMARY KEY,
  thread_id uuid NOT NULL REFERENCES memory_threads(id) ON DELETE CASCADE,
  request_id uuid NOT NULL,
  question text NOT NULL,
  claims jsonb NOT NULL,
  evidence_refs jsonb NOT NULL,
  incomplete boolean NOT NULL,
  unavailable_sources jsonb NOT NULL,
  UNIQUE(thread_id, request_id)
);
CREATE INDEX memory_turn_thread_order ON memory_turns (thread_id, seq);

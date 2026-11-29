CREATE TABLE person_portrait_about (
  person_id uuid PRIMARY KEY,
  user_id uuid NOT NULL,
  digest text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending','ready','unavailable','insufficient')),
  about text NOT NULL DEFAULT '',
  attempts integer NOT NULL DEFAULT 0,
  due_at timestamptz,
  lease uuid,
  FOREIGN KEY (person_id,user_id) REFERENCES people(id,user_id) ON DELETE CASCADE
);

CREATE INDEX person_portrait_about_due ON person_portrait_about(due_at,person_id)
  WHERE status='pending';

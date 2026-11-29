CREATE TABLE openrouter_limit (
  id integer PRIMARY KEY CHECK (id = 1),
  next_at timestamptz NOT NULL DEFAULT CURRENT_TIMESTAMP
);

INSERT INTO openrouter_limit (id) VALUES (1);

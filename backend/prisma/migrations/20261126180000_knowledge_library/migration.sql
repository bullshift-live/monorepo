CREATE TABLE knowledge_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id uuid NOT NULL REFERENCES app_users(id) ON DELETE CASCADE,
  kind text NOT NULL CHECK (kind IN ('document','rule','decision','gbrain')),
  title text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  status text NOT NULL DEFAULT 'ready' CHECK (status IN ('ready','processing','failed')),
  person_id uuid REFERENCES people(id) ON DELETE CASCADE,
  condition text CHECK (condition IN ('price','scope','start','request')),
  source_id uuid REFERENCES knowledge_items(id) ON DELETE SET NULL,
  date date,
  connection_id uuid REFERENCES mcp_connections(id) ON DELETE SET NULL,
  page_ref text,
  origin_key text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE(user_id,origin_key),
  UNIQUE(id,user_id)
);
CREATE TABLE knowledge_passages (
  item_id uuid NOT NULL REFERENCES knowledge_items(id) ON DELETE CASCADE,
  ordinal integer NOT NULL,
  text text NOT NULL,
  location text,
  PRIMARY KEY(item_id,ordinal)
);
CREATE INDEX knowledge_passages_search ON knowledge_passages USING gin(to_tsvector('simple',text));
CREATE TABLE meeting_knowledge_sources (
  meeting_id uuid NOT NULL,
  user_id uuid NOT NULL,
  item_id uuid NOT NULL,
  position integer NOT NULL CHECK (position BETWEEN 0 AND 9),
  PRIMARY KEY(meeting_id,item_id),
  UNIQUE(meeting_id,position),
  FOREIGN KEY(meeting_id,user_id) REFERENCES meetings(id,user_id) ON DELETE CASCADE,
  FOREIGN KEY(item_id,user_id) REFERENCES knowledge_items(id,user_id) ON DELETE CASCADE
);
CREATE INDEX meeting_knowledge_item_idx ON meeting_knowledge_sources(item_id);

CREATE TABLE notion_oauth_states (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  state_hash text NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  claimed boolean NOT NULL DEFAULT false
);
CREATE TABLE notion_connections (
  user_id uuid PRIMARY KEY REFERENCES app_users(id) ON DELETE CASCADE,
  workspace_id uuid NOT NULL,
  workspace_name text NOT NULL,
  credentials text NOT NULL,
  lease uuid,
  due timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'pending',
  synced_at timestamptz
);
CREATE INDEX notion_sync_due ON notion_connections(due);
ALTER TABLE knowledge_items ADD COLUMN notion_edited_at timestamptz;
ALTER TABLE notion_oauth_states ADD COLUMN completion_hash text, ADD COLUMN sealed_grant text;

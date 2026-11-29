CREATE TABLE "mcp_connections" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "server_url" TEXT NOT NULL,
    "server_name" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "issuer" TEXT,
    "scope" TEXT,
    "oauth_client_encrypted" TEXT,
    "oauth_tokens_encrypted" TEXT,
    "connected_at" TIMESTAMPTZ(6),
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "mcp_connections_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "mcp_oauth_flows" (
    "id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "state_hash" TEXT NOT NULL,
    "payload_encrypted" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "mcp_oauth_flows_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "meeting_mcp_sources" (
    "meeting_id" UUID NOT NULL,
    "connection_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "meeting_mcp_sources_pkey" PRIMARY KEY ("meeting_id", "connection_id")
);

CREATE TABLE "meeting_briefings" (
    "id" UUID NOT NULL,
    "meeting_id" UUID NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "payload" JSONB,
    "error" TEXT,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL,
    CONSTRAINT "meeting_briefings_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "mcp_connections_user_id_server_url_key" ON "mcp_connections"("user_id", "server_url");
CREATE INDEX "mcp_connections_user_status_idx" ON "mcp_connections"("user_id", "status");
CREATE UNIQUE INDEX "mcp_oauth_flows_state_hash_key" ON "mcp_oauth_flows"("state_hash");
CREATE INDEX "mcp_oauth_flows_user_expiry_idx" ON "mcp_oauth_flows"("user_id", "expires_at");
CREATE INDEX "meeting_mcp_sources_connection_idx" ON "meeting_mcp_sources"("connection_id");
CREATE UNIQUE INDEX "meeting_briefings_meeting_id_key" ON "meeting_briefings"("meeting_id");

ALTER TABLE "mcp_connections" ADD CONSTRAINT "mcp_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcp_oauth_flows" ADD CONSTRAINT "mcp_oauth_flows_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "mcp_oauth_flows" ADD CONSTRAINT "mcp_oauth_flows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meeting_mcp_sources" ADD CONSTRAINT "meeting_mcp_sources_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meeting_mcp_sources" ADD CONSTRAINT "meeting_mcp_sources_connection_id_fkey" FOREIGN KEY ("connection_id") REFERENCES "mcp_connections"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "meeting_briefings" ADD CONSTRAINT "meeting_briefings_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

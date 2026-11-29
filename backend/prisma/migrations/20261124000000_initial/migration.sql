-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "app_users" (
    "id" UUID NOT NULL,
    "email" TEXT,
    "password_hash" TEXT,
    "name" TEXT NOT NULL,
    "preferences" JSONB NOT NULL DEFAULT '{"language":"ru","hint_frequency":"rare","hint_types":["fact_check","question","goal","tactic","progress"],"retain_transcript":true}',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "app_users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "app_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '30 days'::interval),

    CONSTRAINT "app_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_identities" (
    "provider" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "email" TEXT,
    "name" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "auth_identities_pkey" PRIMARY KEY ("provider","subject")
);

-- CreateTable
CREATE TABLE "devices" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "token_hash" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "devices_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "device_pairings" (
    "id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "poll_hash" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "user_id" UUID,
    "device_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "delivered_at" TIMESTAMPTZ(6),

    CONSTRAINT "device_pairings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "browser_handoffs" (
    "id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "session_id" UUID NOT NULL,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "browser_handoffs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "people" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "notes" TEXT NOT NULL DEFAULT '',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "people_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meetings" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "type" TEXT NOT NULL,
    "person_id" UUID,
    "goals" JSONB NOT NULL,
    "user_role" TEXT NOT NULL DEFAULT '',
    "instructions" TEXT NOT NULL DEFAULT '',
    "scheduled_at" TIMESTAMPTZ(6),
    "language" TEXT NOT NULL DEFAULT 'ru',
    "hint_frequency" TEXT NOT NULL DEFAULT 'rare',
    "hint_types" JSONB NOT NULL DEFAULT '["fact_check","question","goal","tactic","progress"]',
    "retain_transcript" BOOLEAN NOT NULL DEFAULT true,
    "status" TEXT NOT NULL DEFAULT 'draft',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "meeting_id" UUID,
    "status" TEXT NOT NULL DEFAULT 'open',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '7 days'::interval),

    CONSTRAINT "assistant_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_requests" (
    "session_id" UUID NOT NULL,
    "request_id" TEXT NOT NULL,
    "packet" JSONB,
    "hash" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'queued',
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "assistant_requests_pkey" PRIMARY KEY ("session_id","request_id")
);

-- CreateTable
CREATE TABLE "assistant_events" (
    "id" BIGSERIAL NOT NULL,
    "session_id" UUID NOT NULL,
    "payload" JSONB NOT NULL,

    CONSTRAINT "assistant_events_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "assistant_audio_frames" (
    "session_id" UUID NOT NULL,
    "request_id" TEXT NOT NULL,
    "seq" INTEGER NOT NULL,
    "audio" TEXT NOT NULL,
    "sample_rate" INTEGER NOT NULL,

    CONSTRAINT "assistant_audio_frames_pkey" PRIMARY KEY ("session_id","request_id","seq")
);

-- CreateTable
CREATE TABLE "google_oauth_flows" (
    "id" UUID NOT NULL,
    "purpose" TEXT NOT NULL,
    "state_hash" TEXT NOT NULL,
    "poll_hash" TEXT NOT NULL,
    "browser_hash" TEXT NOT NULL,
    "user_id" UUID,
    "session_id" UUID,
    "nonce" TEXT NOT NULL,
    "code_verifier" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "identity" JSONB,
    "credentials" TEXT,
    "error" TEXT,
    "expires_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "google_oauth_flows_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "google_connections" (
    "user_id" UUID NOT NULL,
    "google_sub" TEXT NOT NULL,
    "email" TEXT,
    "refresh_token" TEXT NOT NULL,
    "scopes" JSONB NOT NULL,
    "connected_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "google_connections_pkey" PRIMARY KEY ("user_id")
);

-- CreateTable
CREATE TABLE "telegram_sessions" (
    "id" UUID NOT NULL,
    "token_hash" BYTEA NOT NULL,
    "session_ciphertext" BYTEA NOT NULL,
    "session_iv" BYTEA NOT NULL,
    "session_auth_tag" BYTEA NOT NULL,
    "telegram_user" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_seen_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ(6) NOT NULL DEFAULT (now() + '30 days'::interval),
    "revoked_at" TIMESTAMPTZ(6),

    CONSTRAINT "telegram_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "telegram_selected_chats" (
    "session_id" UUID NOT NULL,
    "chat_id" TEXT NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "telegram_selected_chats_pkey" PRIMARY KEY ("session_id","chat_id")
);

-- CreateIndex
CREATE UNIQUE INDEX "app_sessions_token_hash_key" ON "app_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "app_sessions_user_idx" ON "app_sessions"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "auth_identities_user_id_provider_key" ON "auth_identities"("user_id", "provider");

-- CreateIndex
CREATE UNIQUE INDEX "devices_token_hash_key" ON "devices"("token_hash");

-- CreateIndex
CREATE INDEX "devices_user_id_idx" ON "devices"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "device_pairings_code_hash_key" ON "device_pairings"("code_hash");

-- CreateIndex
CREATE UNIQUE INDEX "device_pairings_poll_hash_key" ON "device_pairings"("poll_hash");

-- CreateIndex
CREATE UNIQUE INDEX "browser_handoffs_code_hash_key" ON "browser_handoffs"("code_hash");

-- CreateIndex
CREATE INDEX "people_user_idx" ON "people"("user_id");

-- CreateIndex
CREATE INDEX "meetings_user_schedule_idx" ON "meetings"("user_id", "scheduled_at");

-- CreateIndex
CREATE INDEX "assistant_sessions_meeting_idx" ON "assistant_sessions"("meeting_id", "status");

-- CreateIndex
CREATE INDEX "assistant_events_session_idx" ON "assistant_events"("session_id", "id");

-- CreateIndex
CREATE UNIQUE INDEX "google_oauth_flows_state_hash_key" ON "google_oauth_flows"("state_hash");

-- CreateIndex
CREATE UNIQUE INDEX "google_oauth_flows_poll_hash_key" ON "google_oauth_flows"("poll_hash");

-- CreateIndex
CREATE UNIQUE INDEX "telegram_sessions_token_hash_key" ON "telegram_sessions"("token_hash");

-- CreateIndex
CREATE INDEX "telegram_sessions_last_seen_idx" ON "telegram_sessions"("last_seen_at");

-- AddForeignKey
ALTER TABLE "app_sessions" ADD CONSTRAINT "app_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "devices" ADD CONSTRAINT "devices_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "device_pairings" ADD CONSTRAINT "device_pairings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "browser_handoffs" ADD CONSTRAINT "browser_handoffs_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "browser_handoffs" ADD CONSTRAINT "browser_handoffs_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "app_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "people" ADD CONSTRAINT "people_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_person_id_fkey" FOREIGN KEY ("person_id") REFERENCES "people"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_sessions" ADD CONSTRAINT "assistant_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_sessions" ADD CONSTRAINT "assistant_sessions_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_requests" ADD CONSTRAINT "assistant_requests_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "assistant_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_events" ADD CONSTRAINT "assistant_events_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "assistant_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "assistant_audio_frames" ADD CONSTRAINT "assistant_audio_frames_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "assistant_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "google_oauth_flows" ADD CONSTRAINT "google_oauth_flows_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "google_oauth_flows" ADD CONSTRAINT "google_oauth_flows_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "app_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "google_connections" ADD CONSTRAINT "google_connections_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "telegram_selected_chats" ADD CONSTRAINT "telegram_selected_chats_session_id_fkey" FOREIGN KEY ("session_id") REFERENCES "telegram_sessions"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "auth_identities" ADD CONSTRAINT "auth_identities_provider_check" CHECK ("provider" IN ('telegram','google'));
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_type_check" CHECK ("type" IN ('technical_debate','negotiation','job_interview','introduction'));
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_goals_check" CHECK (jsonb_array_length("goals") BETWEEN 1 AND 3);
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_language_check" CHECK ("language" IN ('ru','en'));
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_hint_frequency_check" CHECK ("hint_frequency" IN ('rare','normal','on_demand'));
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_status_check" CHECK ("status" = 'draft');
ALTER TABLE "telegram_sessions" ADD CONSTRAINT "telegram_sessions_token_hash_check" CHECK (octet_length("token_hash") = 32);
ALTER TABLE "telegram_sessions" ADD CONSTRAINT "telegram_sessions_iv_check" CHECK (octet_length("session_iv") = 12);
ALTER TABLE "telegram_sessions" ADD CONSTRAINT "telegram_sessions_auth_tag_check" CHECK (octet_length("session_auth_tag") = 16);


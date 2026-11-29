-- CreateTable
CREATE TABLE "GmailMailbox" (
    "id" UUID NOT NULL,
    "userId" UUID NOT NULL,
    "googleSub" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "refreshToken" TEXT NOT NULL,
    "revoked" BOOLEAN NOT NULL DEFAULT false,
    "cursor" TEXT,
    "baseline" TEXT,
    "page" TEXT,
    "scanned" INTEGER NOT NULL DEFAULT 0,
    "due" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "claim" UUID,
    "failures" INTEGER NOT NULL DEFAULT 0,

    CONSTRAINT "GmailMailbox_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GmailMessage" (
    "id" UUID NOT NULL,
    "mailboxId" UUID NOT NULL,
    "source" TEXT NOT NULL,
    "thread" TEXT NOT NULL,
    "labels" TEXT[],
    "name" TEXT NOT NULL,
    "recipient" TEXT NOT NULL,
    "subject" TEXT NOT NULL,
    "preview" TEXT NOT NULL,
    "sentAt" TIMESTAMPTZ(6) NOT NULL,
    "live" BOOLEAN NOT NULL DEFAULT false,
    "handled" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "GmailMessage_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "GmailDraft" (
    "id" UUID NOT NULL,
    "messageId" UUID NOT NULL,
    "recipient" TEXT NOT NULL,
    "thread" TEXT NOT NULL,
    "options" TEXT[],
    "state" TEXT NOT NULL DEFAULT 'ready',
    "selected" TEXT,

    CONSTRAINT "GmailDraft_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "GmailMailbox_userId_key" ON "GmailMailbox"("userId");

-- CreateIndex
CREATE INDEX "GmailMessage_mailboxId_sentAt_idx" ON "GmailMessage"("mailboxId", "sentAt");

-- CreateIndex
CREATE UNIQUE INDEX "GmailMessage_mailboxId_source_key" ON "GmailMessage"("mailboxId", "source");

-- AddForeignKey
ALTER TABLE "GmailMailbox" ADD CONSTRAINT "GmailMailbox_userId_fkey" FOREIGN KEY ("userId") REFERENCES "app_users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GmailMessage" ADD CONSTRAINT "GmailMessage_mailboxId_fkey" FOREIGN KEY ("mailboxId") REFERENCES "GmailMailbox"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "GmailDraft" ADD CONSTRAINT "GmailDraft_messageId_fkey" FOREIGN KEY ("messageId") REFERENCES "GmailMessage"("id") ON DELETE CASCADE ON UPDATE CASCADE;


CREATE UNIQUE INDEX "GmailDraft_messageId_key" ON "GmailDraft"("messageId");

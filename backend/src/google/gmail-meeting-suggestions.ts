import { Injectable } from "@nestjs/common";
import type { GmailMailbox, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { TelegramInvitationClassifier } from "../telegram/telegram-invitation-classifier";
import { GmailApi, GmailRequestError } from "./gmail-api.service";
import { currentText, header, loadTextParts, type GmailMail, type GmailPart } from "./gmail-content";

export function isCalendarMessage(part: GmailPart | undefined): boolean {
  if (!part) return false;
  const sender = header(part, "From").trim().match(/<([^<>]+)>$/)?.[1] ?? header(part, "From").trim();
  return /^(?:calendar-(?:notification|server)@google\.com|noreply@calendar\.google\.com)$/i.test(sender)
    || /^(?:text\/calendar|application\/ics)(?:\s*;|$)/i.test(part.mimeType ?? header(part, "Content-Type"))
    || Boolean(header(part, "X-Google-Calendar-Event-Id"))
    || /^urn:content-classes:calendarmessage$/i.test(header(part, "Content-Class").trim())
    || /\.ics$/i.test(part.filename ?? "")
    || Boolean(part.parts?.some(isCalendarMessage));
}

const retryMs = 5 * 60_000;

@Injectable()
export class GmailMeetingSuggestions {
  constructor(private readonly db: DatabaseService, private readonly api: GmailApi,
    private readonly classifier: TelegramInvitationClassifier) {}

  async scan() {
    const now = new Date();
    const rows = await this.db.gmailMessage.findMany({
      where: { meetingScanDue: { lte: now }, mailbox: { revoked: false }, sentAt: { gt: new Date(+now - 7 * 86_400_000) } },
      orderBy: [{ meetingScanDue: "asc" }, { id: "asc" }], take: 4,
      include: { mailbox: { include: { user: { select: { preferences: true } } } } },
    });
    await Promise.all(rows.map(async row => {
      const lease = new Date(+now + retryMs);
      const claimed = await this.db.gmailMessage.updateMany({
        where: { id: row.id, meetingScanDue: { lte: now }, mailbox: { revoked: false } }, data: { meetingScanDue: lease },
      });
      if (!claimed.count) return;
      let invitation: Awaited<ReturnType<GmailMeetingSuggestions["readInvitation"]>>;
      try {
        const prefs = row.mailbox.user.preferences as { time_zone?: string | null } | null;
        invitation = await this.readInvitation(row.mailbox, row.source, row.sentAt, prefs?.time_zone ?? null);
      } catch (error) {
        if (!(error instanceof GmailRequestError) || error.status !== 404) return; // Retry from the durable lease.
        invitation = null;
      }
      if (invitation === undefined) return;
      await this.db.$transaction(async tx => {
        const [mailbox] = await tx.$queryRaw<{ id: string }[]>`
          SELECT id FROM "GmailMailbox" WHERE id=${row.mailboxId}::uuid AND NOT revoked FOR SHARE`;
        if (!mailbox) return;
        const finished = await tx.gmailMessage.updateMany({
          where: { id: row.id, meetingScanDue: lease }, data: { meetingScanDue: null },
        });
        if (!finished.count || !invitation) return;
        const data: Prisma.MeetingSuggestionUncheckedCreateInput = {
          id: randomUUID(), userId: row.mailbox.userId, gmailMailboxId: row.mailboxId, gmailMessageId: row.source,
          chatId: invitation.sender, messageId: 0n, messageDate: BigInt(Math.floor(+row.sentAt / 1000)), revision: 0n,
          contactName: senderName(row.name, invitation.sender), title: invitation.title,
          proposedScheduledAt: invitation.scheduledAt,
        };
        await tx.meetingSuggestion.createMany({ data, skipDuplicates: true });
      });
    }));
  }

  private async readInvitation(box: GmailMailbox, messageId: string, sentAt: Date, timeZone: string | null) {
    const path = "messages/" + encodeURIComponent(messageId);
    const mail = await this.api.request<GmailMail>(box, path, { format: "full" });
    if (isCalendarMessage(mail.payload) || !mail.labelIds?.includes("INBOX") ||
        mail.labelIds.some(label => ["SENT", "DRAFT", "SPAM", "TRASH"].includes(label))) return null;
    const from = header(mail.payload, "From").trim();
    const sender = (from.match(/<([^<>]+)>$/)?.[1] ?? from).toLowerCase();
    if (sender.length > 254 || !/^[^@\s<>;,]+@[^@\s<>;,]+\.[^@\s<>;,]+$/u.test(sender) || sender === box.email.toLowerCase()) return null;
    await loadTextParts(mail, async id => (await this.api.request<{ data: string }>(box, path + "/attachments/" + encodeURIComponent(id))).data);
    const text = [header(mail.payload, "Subject"), currentText(mail)].filter(Boolean).join("\n");
    if (!text) return null;
    const decision = await this.classifier.classifyEmail(text, Math.floor(+sentAt / 1000), timeZone);
    if (!decision) return undefined;
    if (decision.action !== "suggest" || (decision.scheduledAt && decision.scheduledAt.getTime() <= Date.now())) return null;
    return { sender, title: decision.title, scheduledAt: decision.scheduledAt ?? null };
  }
}

function senderName(from: string, sender: string) {
  return from.replace(/<[^<>]+>\s*$/u, "").trim().replace(/^"|"$/g, "") || sender;
}

import { ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { uuidField } from "../common/validation";
import { TelegramSessionStore } from "../telegram/telegram-session.store";
import { suggestionAccess } from "../telegram/suggestion-access";
import { createImportedMeeting } from "./create-imported-meeting";
import { MeetingBriefingService } from "./meeting-briefing.service";
import { AutoPreparationSources } from "./auto-preparation-sources";

function gmailAccess(lock = false) {
  return Prisma.sql`EXISTS (SELECT 1 FROM "GmailMailbox" mailbox
    WHERE mailbox.id=s.gmail_mailbox_id AND mailbox."userId"=s.user_id AND NOT mailbox.revoked
    ${lock ? Prisma.sql`FOR SHARE` : Prisma.empty})`;
}

type Suggestion = { id: string; gmail_mailbox_id: string | null; source_session_id: string | null; chat_id: string; title: string; contact_name: string; meeting_id: string | null;
  proposed_scheduled_at: Date | null; accepted_scheduled_at: Date | null; accepted_person_id: string | null; status: string };

@Injectable()
export class MeetingSuggestionsService {
  constructor(private readonly db: DatabaseService, private readonly sessions: TelegramSessionStore,
    private readonly sources: AutoPreparationSources, private readonly briefings: MeetingBriefingService) {}

  async list(userId: string) {
    const suggestions = await this.db.$queryRaw`
      SELECT s.id,s.title,s.contact_name,s.created_at,s.proposed_scheduled_at,p.person_id,
        CASE WHEN s.gmail_mailbox_id IS NULL THEN 'telegram' ELSE 'gmail' END AS source
      FROM meeting_suggestions s
      LEFT JOIN people_identities p ON p.user_id=s.user_id AND (CASE WHEN s.gmail_mailbox_id IS NULL THEN p.provider='telegram' AND s.chat_id NOT LIKE '-%'
          ELSE p.provider='email' END) AND p.external_id=s.chat_id
      WHERE s.user_id=${userId}::uuid AND s.status='pending' AND (${suggestionAccess()} OR ${gmailAccess()}) ORDER BY s.created_at DESC,s.id LIMIT 100`;
    return { suggestions };
  }

  private async lock(tx: Prisma.TransactionClient, userId: string, suggestionId: string, sessionId?: string | null) {
    const [s] = await tx.$queryRaw<Suggestion[]>`
      SELECT s.id,s.gmail_mailbox_id,s.chat_id,s.title,s.contact_name,s.meeting_id,s.accepted_person_id,
        s.proposed_scheduled_at,s.accepted_scheduled_at,s.status, COALESCE(g.session_id,pc.session_id) AS source_session_id
      FROM meeting_suggestions s LEFT JOIN telegram_context_cursors g ON g.grant_id=s.personal_grant_id
      LEFT JOIN telegram_sessions ts ON ts.app_owner_id=s.user_id AND s.connection_id LIKE 'personal:%'
      LEFT JOIN telegram_personal_invitation_cursors pc ON pc.session_id=ts.id AND pc.chat_id=s.chat_id
        AND s.connection_id='personal:' || pc.grant_id::text
      WHERE s.id=${uuidField(suggestionId,"suggestion_id")}::uuid AND s.user_id=${userId}::uuid AND (${suggestionAccess(true, sessionId)} OR ${gmailAccess(true)})
      FOR UPDATE OF s`;
    if (!s) throw new NotFoundException("Meeting suggestion not found");
    return s;
  }

  async dismiss(userId: string, suggestionId: string) {
    return this.db.$transaction(async tx => {
      const suggestion = await this.lock(tx,userId,suggestionId);
      if (suggestion.status === "dismissed") return { status: "dismissed" };
      if (suggestion.status !== "pending") throw new ConflictException("Suggestion is no longer pending");
      await tx.meetingSuggestion.update({ where: { id: suggestion.id }, data: { status: "dismissed", title: "" } });
      return { status: "dismissed" };
    });
  }

  async accept(userId: string, suggestionId: string, requestedPerson?: string, confirmedTime?: Date | null) {
    const { meetingId } = await this.acceptSuggestion(userId, suggestionId, requestedPerson, confirmedTime);
    return { meeting_id: meetingId };
  }

  async prepare(userId: string, suggestionId: string, requestedPerson: string | undefined, token: string | undefined,
    confirmedTime?: Date | null) {
    const session = token === undefined ? null : await this.sessions.requireLinkedSession(userId, token);
    const { meetingId, sourceSessionId, gmail } = await this.acceptSuggestion(userId, suggestionId, requestedPerson, confirmedTime, session);
    if (gmail) return this.briefings.prepare(userId, meetingId);
    return this.sources.prepareAcceptedSuggestion(userId, suggestionId, meetingId, sourceSessionId ?? session);
  }

  private async acceptSuggestion(userId: string, suggestionId: string, requestedPerson?: string, confirmedTime?: Date | null, sessionId?: string | null) {
    return this.db.$transaction(async tx => {
      // Two independent invitations may refer to the same new contact.
      await tx.$queryRaw`SELECT id FROM app_users WHERE id=${userId}::uuid FOR UPDATE`;
      const s = await this.lock(tx,userId,suggestionId,sessionId);
      if (s.status === "accepted" && s.meeting_id) {
        if (requestedPerson && requestedPerson !== s.accepted_person_id) {
          throw new ConflictException("Suggestion was accepted with a different participant");
        }
        if (confirmedTime !== undefined && confirmedTime?.getTime() !== s.accepted_scheduled_at?.getTime()) {
          throw new ConflictException("Suggestion was accepted with a different time");
        }
        return { meetingId: s.meeting_id, personId: s.accepted_person_id, sourceSessionId: s.source_session_id, gmail: Boolean(s.gmail_mailbox_id) };
      }
      if (s.status !== "pending") throw new ConflictException("Suggestion is no longer pending");
      if (confirmedTime && (s.proposed_scheduled_at || !s.gmail_mailbox_id)
          && confirmedTime.getTime() !== s.proposed_scheduled_at?.getTime()) {
        throw new ConflictException("Suggested time changed. Refresh the suggestion before confirming");
      }
      const personId = !s.gmail_mailbox_id && s.chat_id.startsWith("-") ? requestedPerson ?? null :
        await this.directParticipant(tx,userId,s,requestedPerson);
      const scheduledAt = confirmedTime ?? null;
      const meetingId = await createImportedMeeting(tx,userId,(s.gmail_mailbox_id ? "gmail:" : "telegram:") + s.id,s.title,personId ? [personId] : [],scheduledAt);
      await tx.meetingSuggestion.update({ where: { id: s.id }, data: {
        acceptedPersonId: personId, acceptedScheduledAt: scheduledAt, meetingId, status: "accepted",
      } });
      if (!s.gmail_mailbox_id) await tx.$executeRaw`INSERT INTO auto_preparations (user_id,source,external_id,expires_at)
        VALUES (${userId}::uuid,'telegram',${s.id},COALESCE(${scheduledAt}::timestamptz, now() + interval '24 hours'))
        ON CONFLICT DO NOTHING`;
      return { meetingId, personId, sourceSessionId: s.source_session_id, gmail: Boolean(s.gmail_mailbox_id) };
    });
  }

  private async directParticipant(tx: Prisma.TransactionClient, userId: string, s: Suggestion, requestedPerson?: string) {
    const provider = s.gmail_mailbox_id ? "email" : "telegram";
    const link = await tx.personIdentity.findUnique({
      where: { userId_provider_externalId: { userId, provider, externalId: s.chat_id } },
    });
    if (link) {
      if (requestedPerson && link.personId !== requestedPerson) throw new ConflictException("Contact already linked to another person");
      return link.personId;
    }
    if (requestedPerson && !await tx.person.findFirst({ where: { id: requestedPerson, userId }, select: { id: true } })) {
      throw new NotFoundException("Person not found");
    }
    const personId = requestedPerson ?? (await tx.person.create({ data: { id: randomUUID(), userId, name: s.contact_name } })).id;
    const added = await tx.personIdentity.createMany({ data: [{ userId, provider, externalId: s.chat_id, personId }], skipDuplicates: true });
    if (!added.count) throw new ConflictException("Contact link changed. Refresh the suggestion");
    return personId;
  }
}

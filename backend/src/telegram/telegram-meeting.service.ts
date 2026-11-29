import type { CalendarBriefingScope } from "../meetings/calendar-preparation-scope";
import type { CalendarPreparationSource } from "../google/google-calendar.service";
import { CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE } from "../google/google-provider.service";
import { ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { AppConfigService } from "../config/app-config.service";
import { DatabaseService } from "../database/database.service";
import { TelegramClientService } from "./telegram-client.service";
import { pruneTelegramHistory } from "./telegram-meeting-cleanup";

import { suggestionAccess } from "./suggestion-access";
import { cachedMeetingHistory } from "./telegram-context-history";

type Target = { userId: string; meetingId: string; grantId: string | null; personId: string; contactId: string; name: string; materialId: string | null; contentHash: string | null };
type PreparationTargets = { people: string[]; targets: Target[]; sessionActive: boolean };
type PreparationHistoryStatus = "not_connected" | "unavailable" | "not_selected" | "partial" | "imported";
const origin = (target: Target) => `telegram:${target.personId}:${target.contactId}`;
export type ReadPreparationTargets = (tx: Prisma.TransactionClient) => Promise<PreparationTargets>;
function limitToSelection(current: PreparationTargets, scope: CalendarBriefingScope | null): PreparationTargets {
  if (!scope) return current;
  return { ...current, people: current.people.filter(id => scope.people.includes(id)),
    targets: current.targets.filter(target => scope.people.includes(target.personId) && scope.telegram.includes(origin(target))) };
}
type HistoryResult = { imported: number; status: "imported" | "not_selected" | "unavailable" };

@Injectable()
export class TelegramMeetingService {
  constructor(private readonly database: DatabaseService, private readonly telegram: TelegramClientService,
    private readonly config: AppConfigService) {}

  async contacts(userId: string, sessionId: string) {
    const page = await this.telegram.accountContacts(userId,sessionId);
    if ("status" in page) return page;
    const {contacts} = page;
    const links = await this.database.personIdentity.findMany({
      where: { userId, provider: "telegram" }, select: { externalId: true, personId: true },
    });
    const owners = new Map(links.map(row => [row.externalId, row.personId]));
    return { contacts: contacts.map(contact => ({ ...contact, ...(owners.has(contact.id) && { person_id: owners.get(contact.id) }) })) };
  }

  async setContact(userId: string, personId: string, contactId: string | null, sessionId?: string) {
    if (contactId && (!sessionId || !(await this.telegram.listPersonalContacts(sessionId)).some(c => c.id === contactId))) {
      throw new ForbiddenException("Choose an existing Telegram contact");
    }
    return this.database.$transaction(async tx => {
      if (sessionId) await this.lockSession(tx, userId, sessionId);
      const person = await tx.$queryRaw<{id: string}[]>`
        SELECT id FROM people WHERE id = ${personId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
      `;
      if (!person.length) throw new NotFoundException("Person not found");
      const where = { userId, personId, provider: "telegram" };
      const previous = await tx.personIdentity.findFirst({ where, select: { externalId: true } });
      if ((previous?.externalId ?? null) === contactId) return { contact_id: contactId };
      await tx.personIdentity.deleteMany({ where });
      if (contactId) {
        const added = await tx.personIdentity.createMany({
          data: [{ ...where, externalId: contactId }], skipDuplicates: true,
        });
        if (!added.count) throw new ConflictException("Telegram contact already belongs to another person");
      }
      await pruneTelegramHistory(tx, userId);
      return { contact_id: contactId };
    });
  }

  async importHistory(userId: string, sessionId: string, meetingId: string, personIds: string[]) {
    const { imported } = await this.syncHistory(userId, sessionId, meetingId, personIds);
    return { imported };
  }

  async importSuggestionHistory(userId: string, sessionId: string, meetingId: string, personId: string, sourceChatId: string) {
    try {
      const result = await this.syncHistory(userId, sessionId, meetingId, [personId], sourceChatId);
      return result.status;
    } catch (error) {
      // The personal session may be revoked after the controller validated its token.
      if (error instanceof ForbiddenException) return "unavailable";
      throw error;
    }
  }

  private async syncHistory(userId: string, sessionId: string, meetingId: string, personIds: string[],
    sourceChatId?: string): Promise<HistoryResult> {
    const eligible = (tx: Prisma.TransactionClient) => this.targets(tx, userId, sessionId, meetingId, personIds, sourceChatId);
    const initial = await this.database.$transaction(eligible);
    if (!initial.length) return { imported: 0, status: "not_selected" };
    let histories: Map<string, string>;
    const timer = new AbortController();
    try {
      const reading = this.readHistories(sessionId, initial);
      const result = sourceChatId === undefined ? await reading : await Promise.race([
        reading, delay(this.config.telegramSuggestionHistoryTimeoutMs, null, { signal: timer.signal }),
      ]);
      if (result === null) return { imported: 0, status: "unavailable" };
      histories = result;
    } catch (error) {
      if (sourceChatId === undefined) throw error;
      return { imported: 0, status: "unavailable" };
    } finally {
      timer.abort();
    }
    return this.database.$transaction(async tx => {
      const targets = await eligible(tx);
      if (!targets.length) return { imported: 0, status: "not_selected" };
      const imported = await this.saveHistories(tx, meetingId, initial, targets, histories);
      return { imported, status: "imported" };
    });
  }

  private async readHistories(sessionId: string, targets: Target[]) {
    const histories = new Map<string,string>();
    const missing: string[] = [];
    for (const target of targets) {
      const content = target.grantId ? await cachedMeetingHistory(this.database, target.userId, target.meetingId,
        sessionId, target.contactId, target.grantId) : undefined;
      if (content === undefined) missing.push(target.contactId);
      else histories.set(target.contactId, content);
    }
    if (missing.length) for (const [id, content] of await this.telegram.readContactHistory(sessionId, missing)) histories.set(id, content);
    return histories;
  }

  private async saveHistories(tx: Prisma.TransactionClient, meetingId: string, initial: Target[], targets: Target[],
    histories: Map<string,string>) {
    let imported = 0;
    let removed = false;
    for (const target of targets) {
      const original = initial.find(t => t.personId === target.personId);
      if (!original || target.contactId !== original.contactId || target.grantId !== original.grantId) throw new ConflictException("Participant Telegram contact changed");
      const content = histories.get(target.contactId);
      if (content === undefined) throw new ConflictException("Participant history is incomplete");
      const originKey = origin(target);
      const title = `Telegram · ${target.name}`.slice(0, 200);
      const previous = target.materialId && await tx.meetingMaterial.findUnique({
        where: { id: target.materialId }, select: { title: true, content: true, telegramGrantId: true },
      });
      if (previous && previous.content === content && previous.title === title && previous.telegramGrantId === target.grantId) continue;
      if (target.materialId !== original.materialId || target.contentHash !== original.contentHash) {
        throw new ConflictException("Meeting history changed during import");
      }
      if (!content) {
        if (target.materialId) {
          await tx.meetingMaterial.delete({ where: { id: target.materialId } });
          removed = true;
        }
        continue;
      }
      if (target.materialId) {
        await tx.meetingMaterial.update({ where: { id: target.materialId }, data: {
          title, content, telegramGrantId: target.grantId, indexStatus: "pending", indexFailures: 0, indexRetryAt: null, indexAttemptId: null, indexStartedAt: null, indexError: null,
        } });
        await tx.$executeRaw`DELETE FROM material_chunks WHERE material_id = ${target.materialId}::uuid`;
      } else {
        if (await tx.meetingMaterial.count({ where: { meetingId } }) >= 50) throw new ConflictException("Meeting material limit reached");
        await tx.meetingMaterial.create({ data: { id: randomUUID(), meetingId, originKey, title, content, telegramGrantId: target.grantId, type: "note", status: "ready" } });
      }
      imported++;
    }
    if (imported || removed) await tx.meetingBriefing.deleteMany({ where: { meetingId } });
    return imported;
  }

  async calendarTargets(tx: Prisma.TransactionClient, source: CalendarPreparationSource, sessionId: string | null, rememberScope = false): Promise<PreparationTargets> {
    const { userId, meetingId, connection } = source;
    const active = await tx.$queryRaw<{user_id: string}[]>`SELECT user_id FROM google_connections WHERE user_id=${userId}::uuid
      AND google_sub=${connection.googleSub} AND refresh_token=${connection.refreshToken}
      AND (scopes ? ${CALENDAR_READ_SCOPE} OR scopes ? ${CALENDAR_WRITE_SCOPE}) FOR SHARE`;
    if (!active.length) throw new ConflictException("Calendar connection changed during preparation");
    const sessionActive = sessionId !== null && await this.hasSession(tx, userId, sessionId);
    const meeting = await this.lockDraft(tx, userId, meetingId);
    const pairs = new Map(source.participants);
    const rows = await tx.$queryRaw<{external_id:string; person_id:string}[]>`
      SELECT i.external_id, i.person_id FROM people_identities i JOIN meetings m ON m.id=${meetingId}::uuid
      WHERE i.user_id=${userId}::uuid AND i.provider='email' AND i.external_id=ANY(${[...pairs.keys()]}::text[])
        AND (i.person_id=m.person_id OR EXISTS (SELECT 1 FROM meeting_participants mp
          WHERE mp.meeting_id=m.id AND mp.person_id=i.person_id)) FOR SHARE OF i`;
    const people = [...new Set(rows.filter(r => pairs.get(r.external_id) === r.person_id).map(r => r.person_id))].sort();
    const targets = sessionId && !sessionActive ? [] : await this.linkedTargets(tx, userId, sessionId, meetingId, people);
    if (rememberScope) {
      const scope = { people, telegram: targets.map(origin).sort() };
      const selection = JSON.stringify(scope);
      await tx.$executeRaw`UPDATE meetings SET preparation_scope=${selection}::jsonb WHERE id=${meetingId}::uuid`;
      // A narrower user selection takes effect even if a later download fails.
      await tx.$executeRaw`DELETE FROM meeting_briefings WHERE meeting_id=${meetingId}::uuid
        AND (calendar_scope IS NULL OR NOT (calendar_scope <@ ${selection}::jsonb))`;
      return { people, targets, sessionActive };
    }
    return limitToSelection({ people, targets, sessionActive }, meeting.preparation_scope);
  }

  async localMeetingTargets(tx: Prisma.TransactionClient, userId: string, meetingId: string,
    sessionId: string | null, from: Date, to: Date): Promise<PreparationTargets> {
    const sessionActive = sessionId !== null && await this.hasSession(tx, userId, sessionId);
    const [meeting] = await tx.$queryRaw<{ person_id: string | null; preparation_scope: CalendarBriefingScope | null }[]>`
      SELECT m.person_id,m.preparation_scope FROM meetings m WHERE m.id=${meetingId}::uuid AND m.user_id=${userId}::uuid
        AND m.status='draft' AND m.origin_key IS NULL
        AND m.scheduled_at >= GREATEST(clock_timestamp(),${from}::timestamptz) AND m.scheduled_at < ${to}::timestamptz
        AND NOT EXISTS (SELECT 1 FROM calendar_publications c WHERE c.meeting_id=m.id)
      FOR UPDATE OF m
    `;
    if (!meeting) throw new ConflictException("Local draft is no longer due for preparation");
    const additional = await tx.meetingParticipant.findMany({where:{meetingId},select:{personId:true}});
    const people = [...new Set([...(meeting.person_id ? [meeting.person_id] : []), ...additional.map(p=>p.personId)])].sort();
    const targets = sessionId && !sessionActive ? [] : await this.linkedTargets(tx, userId, sessionId, meetingId, people);
    return limitToSelection({ people, targets, sessionActive }, meeting.preparation_scope);
  }

  async acceptedSuggestionTargets(tx: Prisma.TransactionClient, userId: string, suggestionId: string, meetingId: string,
    sessionId: string | null): Promise<PreparationTargets> {
    const [source] = await tx.$queryRaw<{ person_id: string | null; chat_id: string }[]>`
      SELECT s.accepted_person_id AS person_id, s.chat_id FROM meeting_suggestions s
      WHERE s.id=${suggestionId}::uuid AND s.user_id=${userId}::uuid AND s.meeting_id=${meetingId}::uuid AND s.status='accepted'
      AND ${suggestionAccess(true, sessionId)} FOR SHARE OF s
    `;
    if (!source) throw new NotFoundException("Accepted Telegram invitation not found");
    const sessionActive = sessionId !== null && await this.hasSession(tx, userId, sessionId);
    const meeting = await this.lockDraft(tx, userId, meetingId);
    if (source.chat_id.startsWith("-")) {
      const personId = source.person_id;
      const people = personId && (meeting.person_id === personId || await tx.meetingParticipant.count({where:{meetingId,personId}}))
        ? [personId] : [];
      return limitToSelection({people,targets:[],sessionActive},meeting.preparation_scope);
    }
    const links = await this.linkedTargets(tx, userId, null, meetingId, source.person_id ? [source.person_id] : [], source.chat_id);
    const targets = sessionId === null ? links : sessionActive ?
      await this.linkedTargets(tx, userId, sessionId, meetingId, links.map(link => link.personId), source.chat_id) : [];
    return limitToSelection({ people: links.map(link => link.personId), targets, sessionActive }, meeting.preparation_scope);
  }

  async readPreparationHistory(eligible: ReadPreparationTargets, sessionId: string | null, initial: PreparationTargets) {
    const histories = new Map<string,string>();
    if (!sessionId || !initial.sessionActive || !initial.targets.length) return histories;
    const timer = new AbortController();
    const deadline = delay(this.config.telegramSuggestionHistoryTimeoutMs, null, { signal: timer.signal });
    try {
      for (const target of initial.targets) {
        const { contactId } = target;
        const current = await Promise.race([
          this.database.$transaction(eligible), deadline,
        ]);
        if (!current || !current.sessionActive) break;
        if (!current.targets.some(allowed => origin(allowed) === origin(target))) continue;
        try {
          const reading = await Promise.race([this.readHistories(sessionId, [target]), deadline]);
          if (!reading) break;
          const content = reading.get(contactId);
          if (content !== undefined) histories.set(contactId, content);
        } catch {
          // A private dialog can become unavailable while other participants are still accessible.
        }
      }
    } finally {
      timer.abort();
    }
    return histories;
  }

  async savePreparationHistory(tx: Prisma.TransactionClient, meetingId: string, sessionId: string | null, initial: PreparationTargets,
    current: PreparationTargets, histories: Map<string,string>) {
    const original = new Set(initial.targets.map(origin));
    const targets = current.targets.filter(target => original.has(origin(target)));
    const people = current.people.filter(id => initial.people.includes(id));
    const available = targets.filter(target => histories.has(target.contactId));
    await this.saveHistories(tx, meetingId, initial.targets, available, histories);
    let status: PreparationHistoryStatus;
    if (!sessionId) status = "not_connected";
    else if (!current.sessionActive) status = "unavailable";
    else if (!targets.length) status = "not_selected";
    else if (!available.length) status = "unavailable";
    else status = available.length === people.length ? "imported" : "partial";
    return { status, scope: { people, telegram: targets.map(origin).sort() } };
  }

  private async lockSession(tx: Prisma.TransactionClient, userId: string, sessionId: string) {
    if (!await this.hasSession(tx, userId, sessionId)) throw new ForbiddenException("Linked Telegram session is no longer available");
  }

  private async hasSession(tx: Prisma.TransactionClient, userId: string, sessionId: string) {
    // The chat selector locks the same session before changing its selection.
    const session = await tx.$queryRaw<{id: string}[]>`
      SELECT s.id FROM telegram_sessions s JOIN auth_identities a
        ON a.provider = 'telegram' AND a.subject = s.telegram_user->>'id'
      JOIN app_users u ON u.id=a.user_id
      WHERE s.id = ${sessionId}::uuid AND a.user_id = ${userId}::uuid
        AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))
        AND s.revoked_at IS NULL AND s.expires_at > clock_timestamp() FOR SHARE OF s,a,u
    `;
    return session.length > 0;
  }

  private async targets(tx: Prisma.TransactionClient, userId: string, sessionId: string, meetingId: string, ids: string[], sourceChatId?: string) {
    await this.lockSession(tx, userId, sessionId);
    await this.lockDraft(tx, userId, meetingId);
    const rows = await this.linkedTargets(tx, userId, sessionId, meetingId, ids, sourceChatId);
    if (sourceChatId === undefined && rows.length !== ids.length) throw new ForbiddenException("Choose linked meeting participants and allow their private chats");
    return rows;
  }

  private async lockDraft(tx: Prisma.TransactionClient, userId: string, meetingId: string) {
    const [meeting] = await tx.$queryRaw<{ status: string; person_id: string | null; preparation_scope: CalendarBriefingScope | null }[]>`
      SELECT status,person_id,preparation_scope FROM meetings WHERE id = ${meetingId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
    `;
    if (!meeting) throw new NotFoundException("Meeting not found");
    if (meeting.status !== "draft") throw new ConflictException("Only a draft meeting can import Telegram history");
    return meeting;
  }

  private linkedTargets(tx: Prisma.TransactionClient, userId: string, sessionId: string | null, meetingId: string, ids: string[], sourceChatId?: string) {
    return tx.$queryRaw<Target[]>`
      SELECT p.id AS "personId", p.user_id AS "userId",m.id AS "meetingId",
        ${sessionId ? Prisma.sql`cursor.grant_id` : Prisma.sql`NULL::uuid`} AS "grantId", p.name, i.external_id AS "contactId", material.id AS "materialId",
        md5(material.content) AS "contentHash"
      FROM people p JOIN people_identities i ON i.person_id = p.id AND i.user_id = p.user_id
      JOIN meetings m ON m.id = ${meetingId}::uuid
      ${sessionId === null ? Prisma.empty : Prisma.sql`JOIN telegram_selected_chats s ON s.session_id = ${sessionId}::uuid AND s.chat_id = i.external_id
        LEFT JOIN telegram_context_cursors cursor ON cursor.session_id=s.session_id AND cursor.chat_id=s.chat_id AND cursor.user_id=p.user_id`}
      LEFT JOIN meeting_materials material ON material.meeting_id = m.id
        AND material.origin_key = 'telegram:' || p.id::text || ':' || i.external_id
      WHERE p.user_id = ${userId}::uuid AND i.provider = 'telegram' AND p.id = ANY(${ids}::uuid[])
        ${sourceChatId === undefined ? Prisma.empty : Prisma.sql`AND i.external_id = ${sourceChatId}`}
        AND (p.id = m.person_id OR EXISTS (
          SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id = m.id AND mp.person_id = p.id
        )) ORDER BY p.id FOR SHARE OF i
    `;
  }
}

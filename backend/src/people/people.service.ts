import { saveIdentities } from "./contact-identities";
import { invalidateCalendarPeople, invalidateParticipantBriefings } from "../meetings/calendar-preparation-scope";
import { pruneTelegramHistory } from "../telegram/telegram-meeting-cleanup";
import { BadRequestException, Injectable, NotFoundException, OnModuleInit } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import type { TelegramAgreement } from "./chat-actions";
import { readPersonMaterials } from "./person-materials";
import { readPersonPortrait } from "./telegram-portrait";
import { record, stringField, uuidField } from "../common/validation";

const personSelect = { id: true, name: true, notes: true, createdAt: true, updatedAt: true, identities: { select: { provider:true, externalId:true }, orderBy: {externalId:"asc"} } } as const;

export type Person = {
  id: string;
  name: string;
  notes: string;
  emails: string[];
  telegram_chat_id: string | null;
  created_at: Date;
  updated_at: Date;
};

@Injectable()
export class PeopleService implements OnModuleInit {
  readonly ready = Promise.resolve();
  constructor(private readonly database: DatabaseService) {}

  async onModuleInit() { await this.ready; }

  async list(userId: string, query?: string) {
    if (query !== undefined && (typeof query !== "string" || query.length > 200))
      throw new BadRequestException("q must be a string up to 200 characters");
    const rows = await this.database.person.findMany({
      where: { userId, ...(query?.trim() ? { name: { contains: query.trim(), mode: "insensitive" } } : {}) },
      orderBy: [{ name: "asc" }, { id: "asc" }], take: 200,
      select: personSelect,
    });
    return rows.map((row) => this.toApi(row));
  }

  async get(userId: string, id: string): Promise<Person> {
    uuidField(id, "person_id");
    const row = await this.database.person.findFirst({ where: { id, userId }, select: personSelect });
    if (!row) throw new NotFoundException("Person not found");
    return this.toApi(row);
  }

  materials(userId: string, personId: string, offset?: string, limit?: string) {
    return readPersonMaterials(this.database, userId, personId, offset, limit);
  }

  telegramPortrait(userId: string, personId: string) {
    return readPersonPortrait(this.database, userId, personId);
  }

  async decisionsForPerson(userId: string, personId: string) {
    const rows = await this.database.knowledgeItem.findMany({
      where: {userId, personId, kind: "decision", status: "ready"}, select: {title: true},
      orderBy: [{date: "desc"}, {createdAt: "desc"}, {id: "asc"}],
    });
    return rows.map(row => row.title);
  }

  telegramAgreements(userId: string, personId: string) {
    return this.database.$queryRaw<TelegramAgreement[]>`SELECT id,text,chat_id,evidence FROM telegram_chat_actions
      WHERE user_id=${userId}::uuid AND person_id=${personId}::uuid AND kind='agreement' AND status='open'
      ORDER BY updated_at DESC,id`;
  }

  async recentReports(userId: string, personId: string) {
    const reports = await this.database.meetingReport.findMany({
      where: { status: "ready", confirmedAt: { not: null }, meeting: { personId, userId } },
      orderBy: [{ confirmedAt: "desc" }, { id: "desc" }], take: 20,
      select: { id: true, confirmedAt: true, payload: true, reviewedPayload: true, meeting: { select: { id: true, title: true } } },
    });
    return reports.map((row) => {
      const data = (row.reviewedPayload ?? row.payload) as { summary?: unknown } | null;
      return {
        report_id: row.id, meeting_id: row.meeting.id, title: row.meeting.title,
        confirmed_at: row.confirmedAt, summary: typeof data?.summary === "string" ? data.summary : "",
      };
    });
  }

  async create(userId: string, value: unknown) {
    const data = record(value);
    this.allowed(data);
    const name = stringField(data.name, "name", 200);
    const notes = data.notes === undefined ? "" : stringField(data.notes, "notes", 10000, 0);
    return this.database.$transaction(async tx => {
      const id = randomUUID();
      await tx.person.create({data:{id,userId,name,notes}});
      await saveIdentities(tx,userId,id,data);
      return this.toApi(await tx.person.findUniqueOrThrow({where:{id},select:personSelect}));
    });
  }

  async update(userId: string, id: string, value: unknown) {
    uuidField(id, "person_id");
    const data = record(value);
    this.allowed(data);
    if (!Object.keys(data).length) throw new BadRequestException("Provide name or notes");
    const update = {
      ...(data.name === undefined ? {} : { name: stringField(data.name, "name", 200) }),
      ...(data.notes === undefined ? {} : { notes: stringField(data.notes, "notes", 10000, 0) }),
      updatedAt: new Date(),
    };
    return this.database.$transaction(async tx => {
      const [current] = await tx.$queryRaw<{name: string; notes: string}[]>`
        SELECT name, notes FROM people WHERE user_id=${userId}::uuid AND id=${id}::uuid FOR UPDATE`;
      if (!current) throw new NotFoundException("Person not found");
      if ((update.name !== undefined && update.name !== current.name) || (update.notes !== undefined && update.notes !== current.notes)) {
        await invalidateParticipantBriefings(tx, userId, id);
      }
      await saveIdentities(tx,userId,id,data);
      return this.toApi(await tx.person.update({ where: { id }, data: update,
        select: personSelect }));
    });
  }

  async remove(userId: string, id: string) {
    await this.get(userId, id);
    await this.database.$transaction(async (tx) => {
      // Confirmation locks the meeting before projecting commitments that reference this person.
      await tx.$queryRaw`SELECT m.id FROM meetings m WHERE m.user_id=${userId}::uuid AND
        (m.person_id=${id}::uuid OR EXISTS (SELECT 1 FROM meeting_participants mp
          WHERE mp.meeting_id=m.id AND mp.person_id=${id}::uuid)) ORDER BY m.id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM people WHERE user_id=${userId}::uuid AND id=${id}::uuid FOR UPDATE`;
      await invalidateParticipantBriefings(tx, userId, id);
      const result = await tx.person.deleteMany({ where: { id, userId } });
      if (!result.count) throw new NotFoundException("Person not found");
      await invalidateCalendarPeople(tx, userId, [id.toLowerCase()]);
      await pruneTelegramHistory(tx, userId);
    });
    return { deleted: true };
  }

  private allowed(data: Record<string, unknown>) {
    if (Object.keys(data).some((key) => !["name", "notes", "emails", "telegram_chat_id"].includes(key))) throw new BadRequestException("Unknown contact field");
  }

  private toApi(row: { id: string; name: string; notes: string; createdAt: Date; updatedAt: Date; identities: {provider:string; externalId:string}[] }): Person {
    return { emails:row.identities.filter(i => i.provider === "email").map(i => i.externalId),
      telegram_chat_id:row.identities.find(i => i.provider === "telegram")?.externalId ?? null, id: row.id, name: row.name, notes: row.notes, created_at: row.createdAt, updated_at: row.updatedAt };
  }
}

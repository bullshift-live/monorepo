import { selectedChats } from "../people/contact-identities";
import { attachDefaultMeetingSources } from "./create-imported-meeting";
import { invalidateCalendarBriefing } from "./calendar-preparation-scope";
import { pruneTelegramHistory } from "../telegram/telegram-meeting-cleanup";
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { PeopleService } from "../people/people.service";
import { record, uuidField } from "../common/validation";
import type { Preferences } from "../auth/auth.types";
import { type MeetingInput, meetingInput, parseGoalStatus, validDate } from "./meeting.validation";

type MeetingRow = Omit<MeetingInput, "scheduled_at"> & {
  calendar_sync_issue: string | null; calendar_scheduled_at: Date | null;
  id: string; status: "draft" | "ending" | "ended"; scheduled_at: Date | null; created_at: Date; updated_at: Date;
};
const select = {
  id: true, title: true, type: true, personId: true, goals: true, userRole: true, instructions: true,
  calendarScheduledAt: true, calendarSyncIssue: true, scheduledAt: true, language: true, hintFrequency: true, hintTypes: true, retainTranscript: true,
  status: true, createdAt: true, updatedAt: true,
  additionalParticipants: { orderBy: { position: "asc" }, select: { personId: true } },
} as const;

@Injectable()
export class MeetingsService {
  readonly ready: Promise<void>;

  constructor(private readonly database: DatabaseService, private readonly people: PeopleService) {
    this.ready = this.people.ready;
  }

  async list(userId: string, date?: string) {
    await this.ready;
    if (date !== undefined && (typeof date !== "string" || !validDate(date))) throw new BadRequestException("date must be a calendar day in YYYY-MM-DD (UTC)");
    const start = date ? new Date(`${date}T00:00:00.000Z`) : undefined;
    const end = start ? new Date(start.getTime() + 86_400_000) : undefined;
    const meetings = await this.database.meeting.findMany({
      where: { userId, ...(start && end ? { scheduledAt: { gte: start, lt: end } } : {}) },
      orderBy: [{ scheduledAt: { sort: "asc", nulls: "last" } }, { createdAt: "desc" }], take: 200, select,
    });
    return meetings.map((row) => this.toApi(row));
  }

  async get(userId: string, id: string): Promise<MeetingRow> {
    await this.ready;
    uuidField(id, "meeting_id");
    const meeting = await this.database.meeting.findFirst({ where: { id, userId }, select });
    if (!meeting) throw new NotFoundException("Meeting not found");
    return this.toApi(meeting);
  }

  async telegramChats(owner: string, id: string) {
    await this.get(owner,id);
    const rows = await this.database.$queryRaw<{chat_id:string}[]>`SELECT DISTINCT x.chat_id
      FROM meeting_telegram_chats x JOIN (${selectedChats(owner)}) g USING(session_id,chat_id)
      WHERE x.meeting_id=${id}::uuid ORDER BY x.chat_id`;
    return rows.map(row => row.chat_id);
  }

  async saveTelegramChats(owner: string, id: string, raw: unknown) {
    uuidField(id,"meeting_id");
    const ids = record(raw).chat_ids;
    if (!Array.isArray(ids) || ids.length > 100 || ids.some(v => typeof v !== "string" || !/^-?\d+$/.test(v)) ||
        new Set(ids).size !== ids.length) throw new BadRequestException("Invalid Telegram chat selection");
    await this.database.$transaction(async tx => {
      this.requireDraft(await this.lockOwnedMeeting(tx,owner,id));
      await tx.$executeRaw`DELETE FROM meeting_telegram_chats WHERE meeting_id=${id}::uuid`;
      const rows = await tx.$queryRaw<{chat_id:string}[]>`INSERT INTO meeting_telegram_chats(meeting_id,session_id,chat_id)
        SELECT ${id}::uuid,g.session_id,g.chat_id FROM (${selectedChats(owner)}) g WHERE g.chat_id=ANY(${ids}::text[])
        RETURNING chat_id`;
      if (new Set(rows.map(row => row.chat_id)).size !== ids.length) throw new BadRequestException("Select only authorized Telegram chats");
      await tx.meetingBriefing.deleteMany({where:{meetingId:id}});
    });
    return ids;
  }

  async create(userId: string, value: unknown) {
    await this.ready;
    const { request_id, ...body } = record(value);
    const requestId = request_id === undefined ? undefined : uuidField(request_id, "request_id");
    const user = await this.database.appUser.findUnique({ where: { id: userId }, select: { preferences: true } });
    if (!user) throw new NotFoundException("User not found");
    const preferences = user.preferences as Preferences;
    const data = meetingInput({
      language: preferences.language, hint_frequency: preferences.hint_frequency,
      hint_types: preferences.hint_types, retain_transcript: preferences.retain_transcript, ...body,
    });
    const meeting = await this.database.$transaction(async tx => {
      if (requestId) {
        await tx.$queryRaw`SELECT id FROM app_users WHERE id=${userId}::uuid FOR NO KEY UPDATE`;
        const existing = await tx.meeting.findUnique({ where: { userId_requestId: { userId, requestId } }, select });
        if (existing) return existing;
      }
      if (data.person_ids.length) await this.checkParticipants(tx, userId, data.person_ids);
      const created = await tx.meeting.create({ data: {
        id: randomUUID(), userId, requestId, title: data.title, type: data.type, personId: data.person_ids[0] ?? null,
        additionalParticipants: { create: this.additionalParticipants(data.person_ids) },
        goals: data.goals as Prisma.InputJsonValue, userRole: data.user_role, instructions: data.instructions,
        scheduledAt: data.scheduled_at ? new Date(data.scheduled_at) : null, language: data.language,
        hintFrequency: data.hint_frequency, hintTypes: data.hint_types as Prisma.InputJsonValue,
        retainTranscript: data.retain_transcript,
      }, select });
      await attachDefaultMeetingSources(tx, userId, created.id, preferences);
      return created;
    });
    return this.toApi(meeting);
  }

  async update(userId: string, id: string, value: unknown) {
    await this.ready;
    uuidField(id, "meeting_id");
    return this.database.$transaction(async (tx) => {
      this.requireDraft(await this.lockOwnedMeeting(tx, userId, id));
      const current = await tx.meeting.findUniqueOrThrow({ where: { id }, select });
      const existing = this.toApi(current);
      const data = meetingInput(value, { ...existing, scheduled_at: existing.scheduled_at?.toISOString() || null });
      const participantsChanged = data.person_ids.join() !== existing.person_ids.join();
      if (participantsChanged && data.person_ids.length) await this.checkParticipants(tx, userId, data.person_ids);
      const updated = await tx.meeting.update({ where: { id }, data: {
        ...(current.calendarSyncIssue === "schedule_conflict" && current.calendarScheduledAt && data.scheduled_at &&
          Date.parse(data.scheduled_at) === current.calendarScheduledAt.getTime() && { calendarSyncIssue: null }),
        ...(participantsChanged && {
          additionalParticipants: { deleteMany: {}, create: this.additionalParticipants(data.person_ids) },
        }),
        title: data.title, type: data.type, personId: data.person_ids[0] ?? null, goals: data.goals as Prisma.InputJsonValue,
        userRole: data.user_role, instructions: data.instructions, scheduledAt: data.scheduled_at ? new Date(data.scheduled_at) : null,
        language: data.language, hintFrequency: data.hint_frequency, hintTypes: data.hint_types as Prisma.InputJsonValue,
        retainTranscript: data.retain_transcript,
      }, select });
      if (participantsChanged) {
        await pruneTelegramHistory(tx, userId, id);
        await tx.meetingBriefing.deleteMany({ where: { meetingId: id } });
      } else if (data.title !== existing.title || data.type !== existing.type
          || data.language !== existing.language || data.user_role !== existing.user_role
          || data.instructions !== existing.instructions || JSON.stringify(data.goals) !== JSON.stringify(existing.goals)) {
        await invalidateCalendarBriefing(tx, id);
      }
      return this.toApi(updated);
    });
  }

  private async checkParticipants(db: Prisma.TransactionClient | typeof this.database, userId: string, ids: string[]) {
    if (await db.person.count({ where: { id: { in: ids }, userId } }) !== ids.length)
      throw new NotFoundException("Person not found");
  }

  private additionalParticipants(personIds: string[]) {
    return personIds.slice(1).map((personId, position) => ({ personId, position }));
  }

  async updateGoal(userId: string, id: string, goalId: string, value: unknown) {
    uuidField(id, "meeting_id");
    goalId = uuidField(goalId, "goal_id").toLowerCase();
    const data = record(value);
    if (Object.keys(data).length !== 1) throw new BadRequestException("Provide only status");
    const status = parseGoalStatus(data.status);
    return this.database.$transaction(async (tx) => {
      this.requireDraft(await this.lockOwnedMeeting(tx, userId, id));
      const current = await tx.meeting.findUniqueOrThrow({ where: { id }, select });
      const meeting = this.toApi(current);
      const goals = meeting.goals.map((goal) => goal.id === goalId ? { ...goal, status } : goal);
      if (goals.every((goal, index) => goal === meeting.goals[index])) throw new NotFoundException("Meeting goal not found");
      return this.toApi(await tx.meeting.update({ where: { id }, data: { goals }, select }));
    });
  }

  private async lockOwnedMeeting(tx: Prisma.TransactionClient, userId: string, id: string) {
    const locked = await tx.$queryRaw<{ status: string }[]>`
      SELECT "status" FROM "meetings" WHERE "id"=${id}::uuid AND "user_id"=${userId}::uuid FOR UPDATE
    `;
    if (!locked.length) throw new NotFoundException("Meeting not found");
    return locked[0].status;
  }

  private requireDraft(status: string) {
    if (status !== "draft") throw new ConflictException("Meeting is ending or already ended");
  }

  async remove(userId: string, id: string) {
    await this.ready;
    uuidField(id, "meeting_id");
    return this.database.$transaction(async (tx) => {
      await this.lockOwnedMeeting(tx, userId, id);
      const active = await tx.assistantSession.count({ where: { meetingId: id, status: { not: "closed" }, expiresAt: { gt: new Date() } } });
      if (active) throw new ConflictException("End the live meeting session first");
      await tx.meeting.delete({ where: { id } });
      return { deleted: true };
    });
  }

  private toApi(row: {
    id: string; title: string; type: string; personId: string | null; goals: Prisma.JsonValue; userRole: string;
    instructions: string; scheduledAt: Date | null; language: string; hintFrequency: string; hintTypes: Prisma.JsonValue;
    retainTranscript: boolean; status: string; createdAt: Date; updatedAt: Date;
    calendarScheduledAt: Date | null; calendarSyncIssue: string | null;
    additionalParticipants: { personId: string }[];
  }): MeetingRow {
    const person_ids = [...(row.personId ? [row.personId] : []), ...row.additionalParticipants.map((item) => item.personId)];
    return {
      id: row.id, title: row.title, type: row.type, goals: row.goals as MeetingInput["goals"],
      user_role: row.userRole, instructions: row.instructions, scheduled_at: row.scheduledAt, language: row.language as MeetingInput["language"],
      hint_frequency: row.hintFrequency as MeetingInput["hint_frequency"], hint_types: row.hintTypes as string[],
      retain_transcript: row.retainTranscript, status: row.status as MeetingRow["status"], created_at: row.createdAt, updated_at: row.updatedAt,
      calendar_sync_issue: row.calendarSyncIssue, calendar_scheduled_at: row.calendarScheduledAt,
      person_ids: person_ids as MeetingInput["person_ids"],
    } as MeetingRow;
  }
}

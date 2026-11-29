import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import type { Commitment, Prisma } from "@prisma/client";
import { record, stringField, uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { validDate } from "../meetings/meeting.validation";
import { listPersonCommitments, updateTelegramCommitment } from "./chat-actions";

const STATUSES = ["open", "done", "cancelled"] as const;
const origin = { report: { select: { meetingId: true } } } as const;
type CommitmentRow = Commitment & { report: { meetingId: string } };

@Injectable()
export class CommitmentsService {
  constructor(private readonly database: DatabaseService) {}

  async listForPerson(userId: string, value: string, status: unknown = "open", offset?: unknown, limit?: unknown) {
    const personId = uuidField(value, "person_id");
    if (status !== "all" && status !== "closed" && !STATUSES.some((item) => item === status)) {
      throw new BadRequestException("status must be open, done, cancelled, closed or all");
    }
    const skip = this.pageValue(offset, "offset", 0, 0, 10_000);
    const take = this.pageValue(limit, "limit", 50, 1, 100);
    return listPersonCommitments(this.database, userId, personId, status as string, skip, take);
  }

  async update(userId: string, value: string, input: unknown) {
    const id = uuidField(value, "commitment_id");
    const body = record(input);
    const keys = Object.keys(body);
    if (!keys.length || keys.some((key) => !["who", "due_date", "status"].includes(key))) {
      throw new BadRequestException("Provide who, due_date or status");
    }
    const data: Prisma.CommitmentUpdateInput = {};
    if (Object.hasOwn(body, "who")) {
      data.who = body.who === null ? null : stringField(body.who, "who", 160);
      if (data.who?.includes("\0")) throw new BadRequestException("Invalid who");
    }
    if (Object.hasOwn(body, "due_date")) {
      if (body.due_date !== null && (typeof body.due_date !== "string" || !validDate(body.due_date))) {
        throw new BadRequestException("due_date must be a YYYY-MM-DD date or null");
      }
      data.dueDate = body.due_date === null ? null : new Date(body.due_date as string);
    }
    if (Object.hasOwn(body, "status")) {
      const status = STATUSES.find((item) => item === body.status);
      if (!status) throw new BadRequestException("status must be open, done or cancelled");
      data.status = status;
    }

    return this.database.$transaction(async (tx) => {
      // Use the same report lock order as confirmation before touching its commitments.
      const [report] = await tx.$queryRaw<{ id: string }[]>`
        SELECT r."id" FROM "commitments" c
        JOIN "people" p ON p."id"=c."person_id"
        JOIN "meeting_reports" r ON r."id"=c."report_id"
        JOIN "meetings" m ON m."id"=r."meeting_id" AND m."person_id"=p."id"
        WHERE c."id"=${id}::uuid AND p."user_id"=${userId}::uuid AND m."user_id"=${userId}::uuid
          AND r."status"='ready' AND r."confirmed_at" IS NOT NULL FOR UPDATE OF r
      `;
      if (!report) {
        const status = keys.length === 1 && typeof data.status === "string" ? data.status : undefined;
        return updateTelegramCommitment(tx, userId, id, status);
      }
      const row = await tx.commitment.findFirst({ where: { id, reportId: report.id }, select: { id: true } });
      if (!row) throw new NotFoundException("Commitment not found");
      const result = await tx.commitment.updateMany({ where: { id, reportId: report.id }, data });
      if (!result.count) throw new NotFoundException("Commitment not found");
      return this.view(await tx.commitment.findUniqueOrThrow({ where: { id }, include: origin }));
    });
  }

  private view(row: CommitmentRow) {
    return {
      id: row.id, person_id: row.personId, report_id: row.reportId, meeting_id: row.report.meetingId,
      who: row.who, what: row.what, due_date: row.dueDate?.toISOString().slice(0, 10) ?? null,
      status: row.status, event_ids: row.eventIds, created_at: row.createdAt, updated_at: row.updatedAt,
    };
  }

  private pageValue(value: unknown, name: string, fallback: number, min: number, max: number) {
    if (value === undefined) return fallback;
    const parsed = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : NaN;
    if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
      throw new BadRequestException(`${name} must be from ${min} to ${max}`);
    }
    return parsed;
  }
}

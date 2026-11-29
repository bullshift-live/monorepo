import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import type { MeetingMaterial, Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { operationLogFields, runWithOperation } from "../common/operation-context";
import { record, stringField, uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { invalidateCalendarBriefing } from "./calendar-preparation-scope";
import { parseMaterialFile } from "./material-file";
import { fetchMaterialUrl, MaterialUrlError, parseMaterialUrl } from "./material-url";

const MAX_MATERIALS = 50;
const NOTE_MAX_CHARS = 20_000;
const LINK_ERROR = "Failed to fetch text from the link.";

const metadata = {
  id: true, meetingId: true, type: true, title: true, status: true, filename: true,
  sourceUrl: true, error: true, indexStatus: true, indexError: true, createdAt: true, updatedAt: true,
} as const;

type MaterialMetadata = Pick<MeetingMaterial, keyof typeof metadata>;
type MaterialInput = Omit<Prisma.MeetingMaterialUncheckedCreateInput, "id" | "meetingId">;

@Injectable()
export class MeetingMaterialsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MeetingMaterialsService.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(private readonly database: DatabaseService) {}

  onModuleInit() {
    this.timer = setInterval(() => this.wake(), 1_000);
    this.timer.unref();
    this.wake();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.active;
  }

  async create(userId: string, meetingIdValue: string, body: unknown, file?: Express.Multer.File) {
    const meetingId = uuidField(meetingIdValue, "meeting_id");
    const { request_id, ...fields } = record(body);
    const requestId = request_id === undefined ? undefined : uuidField(request_id, "request_id");
    const data = await this.parse(fields, file);
    const material = await this.database.$transaction(async (tx) => {
      const meeting = await this.lockMeeting(tx, userId, meetingId);
      if (!meeting) throw new NotFoundException("Meeting not found");
      if (requestId) {
        const existing = await tx.meetingMaterial.findUnique({ where: { meetingId_requestId: { meetingId, requestId } }, select: metadata });
        if (existing) return existing;
      }
      if (await tx.meetingMaterial.count({ where: { meetingId } }) >= MAX_MATERIALS) {
        throw new ConflictException("Meeting material limit reached");
      }
      const row = await tx.meetingMaterial.create({ data: { ...data, id: randomUUID(), meetingId, requestId }, select: metadata });
      if (meeting.status === "draft") await invalidateCalendarBriefing(tx, meetingId);
      return row;
    });
    if (material.status === "queued") this.wake();
    return this.view(material);
  }

  async list(userId: string, meetingIdValue: string) {
    const meetingId = uuidField(meetingIdValue, "meeting_id");
    const meeting = await this.database.meeting.findFirst({
      where: { id: meetingId, userId },
      select: { materials: { orderBy: [{ createdAt: "asc" }, { id: "asc" }], select: metadata } },
    });
    if (!meeting) throw new NotFoundException("Meeting not found");
    return meeting.materials.map((material) => this.view(material));
  }

  async get(userId: string, meetingIdValue: string, idValue: string) {
    const row = await this.database.meetingMaterial.findFirst({
      where: { ...this.scope(userId, meetingIdValue, idValue) },
      select: { ...metadata, content: true },
    });
    if (!row) throw new NotFoundException("Material not found");
    return { ...this.view(row), content: row.content };
  }

  async remove(userId: string, meetingIdValue: string, idValue: string) {
    const where = this.scope(userId, meetingIdValue, idValue);
    await this.database.$transaction(async tx => {
      const meeting = await this.lockMeeting(tx, userId, where.meetingId);
      if (!meeting) throw new NotFoundException("Material not found");
      const removed = await tx.$queryRaw<{ origin_key: string | null }[]>`
        DELETE FROM meeting_materials m USING meetings t WHERE t.id=m.meeting_id AND t.user_id=${userId}::uuid
        AND t.id=${where.meetingId}::uuid AND m.id=${where.id}::uuid RETURNING m.origin_key`;
      if (!removed.length) throw new NotFoundException("Material not found");
      if (removed[0].origin_key) await tx.meetingBriefing.deleteMany({ where: { meetingId: where.meetingId } });
      else if (meeting.status === "draft") await invalidateCalendarBriefing(tx, where.meetingId);
    });
    return { deleted: true };
  }

  async reindex(userId: string, meetingIdValue: string, idValue: string) {
    return this.database.$transaction(async (tx) => {
      const where = this.scope(userId, meetingIdValue, idValue);
      const row = await tx.meetingMaterial.findFirst({ where, select: metadata });
      if (!row) throw new NotFoundException("Material not found");
      if (row.status !== "ready") throw new ConflictException("Material text is not available yet");
      const claimed = await tx.meetingMaterial.updateMany({
        where: { ...where, status: "ready", indexStatus: { in: ["ready", "failed"] } },
        data: { indexStatus: "pending", indexFailures: 0, indexRetryAt: null, indexError: null, indexAttemptId: null, indexStartedAt: null },
      });
      if (claimed.count) await tx.$executeRaw`DELETE FROM "material_chunks" WHERE "material_id" = ${row.id}::uuid`;
      return this.view(await tx.meetingMaterial.findFirstOrThrow({ where, select: metadata }));
    });
  }

  async updateNote(userId: string, meetingIdValue: string, idValue: string, value: unknown) {
    const body = record(value);
    if (Object.keys(body).some((key) => key !== "title" && key !== "content")) {
      throw new BadRequestException("Unknown note fields");
    }
    const note = await this.parse({ ...body, type: "note" });
    const where = this.scope(userId, meetingIdValue, idValue);
    return this.database.$transaction(async (tx) => {
      const meeting = await this.lockMeeting(tx, userId, where.meetingId);
      if (!meeting) throw new NotFoundException("Note not found");
      const existing = await tx.meetingMaterial.findFirst({ where: { ...where, type: "note" }, select: { ...metadata, content: true } });
      if (!existing) throw new NotFoundException("Note not found");
      if (existing.title === note.title && existing.content === note.content) return this.view(existing);
      const updated = await tx.meetingMaterial.update({
        where: { id: existing.id }, select: metadata,
        data: { title: note.title, content: note.content, indexStatus: "pending", indexFailures: 0, indexRetryAt: null, indexError: null, indexAttemptId: null, indexStartedAt: null },
      });
      await tx.$executeRaw`DELETE FROM "material_chunks" WHERE "material_id" = ${where.id}::uuid`;
      if (meeting.status === "draft") await invalidateCalendarBriefing(tx, where.meetingId);
      return this.view(updated);
    });
  }

  private async lockMeeting(tx: Prisma.TransactionClient, userId: string, meetingId: string) {
    const [meeting] = await tx.$queryRaw<{ status: string }[]>`
      SELECT status FROM meetings WHERE id = ${meetingId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
    `;
    return meeting;
  }

  private scope(userId: string, meetingId: string, id: string) {
    return {
      id: uuidField(id, "material_id"),
      meetingId: uuidField(meetingId, "meeting_id"),
      meeting: { userId },
    };
  }

  private async parse(value: unknown, file?: Express.Multer.File): Promise<MaterialInput> {
    const body = record(value);
    const type = file ? "file" : body.type;
    const fields = type === "file" ? ["type", "title"] : type === "note" ? ["type", "title", "content"] : ["type", "title", "url"];
    if (Object.keys(body).some((key) => !fields.includes(key))) throw new BadRequestException("Unknown material fields");
    if (type === "file") {
      if (body.type !== undefined && body.type !== "file") throw new BadRequestException("type must be file");
      const parsed = await parseMaterialFile(file);
      const title = body.title === undefined ? parsed.filename.slice(0, 200) : this.title(body.title);
      return { type, title, content: parsed.content, filename: parsed.filename, status: "ready" };
    }
    if (type !== "note" && type !== "url") throw new BadRequestException("type must be note, file or url");
    const title = this.title(body.title);
    if (type === "url") return { type, title, sourceUrl: parseMaterialUrl(body.url), status: "queued" };
    const content = stringField(body.content, "content", NOTE_MAX_CHARS);
    if (content.includes("\0")) throw new BadRequestException("Invalid note text");
    return { type, title, content, status: "ready" };
  }

  private title(value: unknown) {
    const title = stringField(value, "title", 200);
    if (title.includes("\0")) throw new BadRequestException("Invalid material title");
    return title;
  }

  private view(row: MaterialMetadata) {
    return {
      id: row.id, meeting_id: row.meetingId, type: row.type, title: row.title,
      status: ["queued", "fetching"].includes(row.status) ? "processing" : row.status,
      filename: row.filename, url: row.sourceUrl, error: row.error,
      index_status: row.indexStatus, index_error: row.indexError,
      created_at: row.createdAt, updated_at: row.updatedAt,
    };
  }

  private wake() {
    if (this.active || this.shutdown.signal.aborted) return;
    this.active = this.fetchOne()
      .catch(() => this.logger.warn("Failed to process material queue"))
      .finally(() => { this.active = undefined; });
  }

  private async fetchOne() {
    // A fetch interrupted by a crash becomes retryable by removing and adding the URL again.
    await this.database.meetingMaterial.updateMany({
      where: { status: "fetching", updatedAt: { lt: new Date(Date.now() - 60_000) } },
      data: { status: "failed", error: LINK_ERROR },
    });
    const [job] = await this.database.$queryRaw<{ id: string; source_url: string; meeting_id: string }[]>`
      UPDATE "meeting_materials"
      SET "status" = 'fetching', "updated_at" = clock_timestamp()
      WHERE "id" = (
        SELECT "id" FROM "meeting_materials" WHERE "status" = 'queued'
        ORDER BY "updated_at", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "source_url", "meeting_id"
    `;
    if (!job) return;
    await runWithOperation({ operationId: job.id, meetingId: job.meeting_id }, () => this.processJob(job));
  }

  private async processJob(job: { id: string; source_url: string; meeting_id: string }) {
    const where = { id: job.id, status: "fetching" };
    let data: Prisma.MeetingMaterialUpdateManyMutationInput;
    try {
      const content = await fetchMaterialUrl(job.source_url, this.shutdown.signal);
      data = { content, status: "ready" };
    } catch (error) {
      if (!this.shutdown.signal.aborted) this.logger.warn({ event: "material_fetch_failed", ...operationLogFields() });
      data = this.shutdown.signal.aborted
        ? { status: "queued" }
        : { status: "failed", error: error instanceof MaterialUrlError ? error.message : LINK_ERROR };
    }
    await this.database.meetingMaterial.updateMany({ where, data });
  }
}

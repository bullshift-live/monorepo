import { readableBriefing } from "../knowledge/decision-evidence";
import { type CalendarBriefingScope, sameCalendarScope } from "./calendar-preparation-scope";
import { ConflictException, Injectable, Logger, NotFoundException, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { Prisma, type MeetingBriefing } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { assistantLanguage, isSupportedLanguage } from "../auth/assistant-language";
import { observeStage, type StageOutcome } from "../common/metrics";
import { operationLogFields, runWithOperation } from "../common/operation-context";
import { uuidField } from "../common/validation";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import { KnowledgeService } from "../knowledge/knowledge.service";
import { meetingSearchText } from "../mcp/gbrain-search";
import { readMeetingPortraits } from "../people/telegram-portrait";
import { readParticipantNotes } from "./participant-notes";
import { PersonMemoryService } from "./person-memory.service";
import { MaterialIndexService } from "./material-index.service";
import { MeetingMcpContextService } from "../mcp/meeting-mcp-context.service";
import { briefingContext, briefingPrompt, parseBriefing } from "./briefing-content";

const GENERATION_TIMEOUT_MS = 60_000;
const LEASE_MS = 90_000;
const MAX_OUTPUT_CHARS = 24_000;
const GENERATION_ERROR = "Failed to prepare the briefing. Start preparation again.";

@Injectable()
export class MeetingBriefingService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(MeetingBriefingService.name);
  private readonly shutdown = new AbortController();
  private timer?: NodeJS.Timeout;
  private active?: Promise<void>;

  constructor(
    private readonly database: DatabaseService,
    private readonly model: OpenRouterService,
    private readonly mcp: MeetingMcpContextService,
    private readonly materialIndex: MaterialIndexService,
    private readonly personMemory: PersonMemoryService,
    private readonly knowledge?: KnowledgeService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => this.wake(), 1000);
    this.timer.unref();
    this.wake();
  }

  async onModuleDestroy() {
    clearInterval(this.timer);
    this.shutdown.abort();
    await this.active;
  }

  async prepare(userId: string, meetingIdValue: string, options?: { autoClaim?: string; forSuggestion?: boolean; calendarScope?: (tx: Prisma.TransactionClient) => Promise<CalendarBriefingScope> }) {
    const meetingId = uuidField(meetingIdValue, "meeting_id");
    const fromSource = options?.forSuggestion || options?.calendarScope;
    // Validating cached pages uses remote I/O, so do it after releasing the meeting lock.
    // An invalid generation is removed by ID; the next pass queues or reuses its successor.
    for (let attempt = 0; attempt < 3; attempt++) {
      const row = await this.database.$transaction(async (tx) => {
        if (options?.autoClaim) {
          const held = await tx.$queryRaw<{user_id: string}[]>`SELECT user_id FROM auto_preparations WHERE user_id=${userId}::uuid
            AND claim=${options.autoClaim}::uuid AND status='running' AND expires_at>now() FOR UPDATE`;
          if (!held.length) throw new ConflictException("Automatic preparation was superseded");
        }
        let scope = options?.calendarScope ? await options.calendarScope(tx) : null;
        const [meeting] = await tx.$queryRaw<{ status: string; origin_key: string | null; language: string; preferences: unknown; restricted: boolean }[]>`
          SELECT status,origin_key,language,(SELECT preferences FROM app_users WHERE id=meetings.user_id) AS preferences,
            (preparation_scope IS NOT NULL OR EXISTS
            (SELECT 1 FROM auto_preparations j WHERE j.meeting_id=meetings.id) OR EXISTS
            (SELECT 1 FROM calendar_publications p WHERE p.meeting_id=meetings.id)) AS restricted FROM meetings WHERE "id" = ${meetingId}::uuid AND "user_id" = ${userId}::uuid FOR UPDATE
        `;
        if (!meeting) throw new NotFoundException("Meeting not found");
        const existing = await tx.meetingBriefing.findUnique({ where: { meetingId } });
        if (!options?.calendarScope) {
          if (existing?.calendarScope) scope = existing.calendarScope as CalendarBriefingScope;
          else if (meeting.restricted || meeting.origin_key?.startsWith("google:")) scope = { people: [], telegram: [] };
        }
        const sameScope = existing && sameCalendarScope(existing.calendarScope, scope);
        if (fromSource && meeting.status !== "draft") throw new ConflictException("Only a draft meeting can be prepared from this source");
        const processing = existing?.status === "processing" && existing.updatedAt.getTime() > Date.now() - LEASE_MS;
        const payload = existing?.payload;
        const storedLanguage = payload && typeof payload === "object" && !Array.isArray(payload) ? payload.output_language : null;
        // Older briefs used the meeting language and did not record it in the payload.
        const existingLanguage = isSupportedLanguage(storedLanguage) ? storedLanguage : meeting.language;
        const reuseReady = fromSource && existing?.status === "ready" && existingLanguage === assistantLanguage(meeting.preferences);
        let result = existing;
        if (!result || !sameScope || !(processing || result.status === "queued" || reuseReady)) {
          const id = randomUUID();
          result = await tx.meetingBriefing.upsert({
            where: { meetingId },
            create: { id, meetingId, status: "queued", calendarScope: scope ?? Prisma.DbNull },
            update: { id, status: "queued", calendarScope: scope ?? Prisma.DbNull, payload: Prisma.DbNull, error: null },
          });
        }
        if (options?.autoClaim && result.status !== "ready") {
          await tx.autoPreparation.updateMany({where:{userId,claim:options.autoClaim},
            data:{claim:null,status:"waiting",meetingId,briefingId:result.id,nextAt:new Date(Date.now()+5000)}});
        }
        return result;
      });
      this.wake();
      const result = await this.view(userId, row, meetingId);
      if (row.status !== "ready") return result;
      if (!result.briefing_id) continue;
      if (options?.autoClaim) {
        const held = await this.database.autoPreparation.updateMany({
          where: { userId, claim: options.autoClaim, status: "running", expiresAt: { gt: new Date() } },
          data: { claim: null, status: "waiting", meetingId, briefingId: row.id, nextAt: new Date(Date.now() + 5000) },
        });
        if (!held.count) throw new ConflictException("Automatic preparation was superseded");
      }
      return result;
    }
    throw new ConflictException("Briefing changed during preparation. Try again.");
  }

  async get(userId: string, meetingIdValue: string) {
    const meetingId = uuidField(meetingIdValue, "meeting_id");
    const meeting = await this.database.meeting.findFirst({ where: { id: meetingId, userId }, select: { briefing: true } });
    if (!meeting) throw new NotFoundException("Meeting not found");
    return this.view(userId, meeting.briefing, meetingId);
  }

  private async view(userId: string, row: MeetingBriefing | null, meetingId: string) {
    if (!row) return { meeting_id: meetingId, briefing_id: null, status: "not_started" };
    const expired = row.status === "processing" && row.updatedAt.getTime() <= Date.now() - LEASE_MS;
    let status = row.status;
    if (status === "queued") status = "processing";
    if (expired) status = "failed";
    const briefing = status === "ready" ? await readableBriefing(this.database, userId, meetingId, row.payload, this.knowledge) : null;
    if (status === "ready" && row.payload && !briefing) {
      await this.database.meetingBriefing.deleteMany({ where: { id: row.id, meetingId, status: "ready" } });
      return { meeting_id: meetingId, briefing_id: null, status: "not_started" };
    }
    const portraits = status === "ready" ? await readMeetingPortraits(this.database, userId, meetingId, row.id) : undefined;
    if (status === "ready" && !await this.database.meetingBriefing.count({ where: { id: row.id, meetingId, status: "ready" } }))
      return { meeting_id: meetingId, briefing_id: null, status: "not_started" };
    return {
      meeting_id: meetingId,
      briefing_id: row.id,
      status,
      updated_at: row.updatedAt,
      ...(status === "failed" && { error: row.error || GENERATION_ERROR }),
      // Fetch Telegram-derived sections at read time. Revoked or edited messages
      // must disappear even when the generated briefing is already cached.
      ...(status === "ready" && { briefing,
        participant_portraits: portraits }),
    };
  }

  private wake() {
    if (this.active || this.shutdown.signal.aborted) return;
    this.active = this.runOne()
      .catch(() => this.logger.warn("Failed to process briefing queue"))
      .finally(() => { this.active = undefined; });
  }

  private async runOne() {
    const [job] = await this.database.$queryRaw<{ id: string; meeting_id: string; calendar_scope: CalendarBriefingScope | null }[]>`
      UPDATE "meeting_briefings"
      SET "status" = 'processing', "updated_at" = clock_timestamp()
      WHERE "id" = (
        SELECT "id" FROM "meeting_briefings" WHERE "status" = 'queued'
        ORDER BY "updated_at", "id" LIMIT 1 FOR UPDATE SKIP LOCKED
      )
      RETURNING "id", "meeting_id", "calendar_scope"
    `;
    if (!job) return;
    await runWithOperation({ operationId: job.id, meetingId: job.meeting_id }, () => this.processJob(job));
  }

  private async processJob(job: { id: string; meeting_id: string; calendar_scope: CalendarBriefingScope | null }) {
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(GENERATION_TIMEOUT_MS)]);
    const where = { id: job.id, status: "processing" };
    const startedAt = Date.now();
    let outcome: StageOutcome = "skipped";
    try {
      signal.throwIfAborted();
      const meeting = await this.database.meeting.findUniqueOrThrow({
        where: { id: job.meeting_id },
        select: { id: true, userId: true, personId: true, title: true, type: true, userRole: true, instructions: true, language: true, goals: true,
          user: { select: { preferences: true } } },
      });
      const query = meetingSearchText(meeting.title, meeting.goals);
      const retrievalDeadline = AbortSignal.any([signal, AbortSignal.timeout(5_000)]);
      const people = job.calendar_scope?.people ?? (meeting.personId ? [meeting.personId] : []);
      const [sources, materials, memory, knowledge] = await Promise.all([
        this.mcp.collect(meeting.userId, meeting.id, signal),
        this.materialIndex.search(meeting.userId, meeting.id, [query,meeting.instructions].filter(Boolean).join(" ").slice(0,4000), retrievalDeadline, job.calendar_scope?.telegram),
        this.personMemory.search(meeting.userId, people, query, retrievalDeadline),
        this.knowledge?.retrieve(meeting.userId, meeting.id, query, "briefing", true, retrievalDeadline),
      ]);
      signal.throwIfAborted();
      const notes = await this.database.transaction(async tx => {
        // A concurrent card edit may already have checked for a briefing before
        // this first job was inserted. Wait for it, then read its committed note.
        await tx.query(`SELECT p.id FROM meetings m JOIN people p ON p.user_id=m.user_id
          WHERE m.id=$1::uuid AND m.user_id=$2::uuid AND (p.id=m.person_id OR EXISTS
            (SELECT 1 FROM meeting_participants mp WHERE mp.meeting_id=m.id AND mp.person_id=p.id))
          ORDER BY p.id FOR SHARE OF p`, [meeting.id, meeting.userId]);
        return readParticipantNotes(tx, meeting.userId, meeting.id, job.id);
      });
      if (notes === null) return;
      const authorized = await this.knowledge?.authorized(meeting.userId, meeting.id, knowledge ?? [], retrievalDeadline);
      const outputLanguage = assistantLanguage(meeting.user.preferences);
      const context = briefingContext({ ...meeting, outputLanguage }, sources, materials, memory, notes, authorized);
      let output = "";
      for await (const event of this.model.complete(context.input, {
        model: "", systemPrompt: briefingPrompt(outputLanguage), conversation: [],
      }, signal)) {
        if (event.event === "error") throw new Error("Briefing provider failed");
        if (event.event === "token" && typeof event.data.text === "string") output += event.data.text;
        if (output.length > MAX_OUTPUT_CHARS) throw new Error("Briefing output too large");
      }
      signal.throwIfAborted();
      const briefing = parseBriefing(output, context);
      const verified = new Set(authorized?.map(hit => hit.item_id));
      const revisions = new Map(knowledge?.filter(hit => verified.has(hit.item_id)).map(hit => [hit.item_id,hit.revision ?? null]));
      const versions = Array.from(revisions, ([item_id, revision]) => ({ item_id, revision }));
      const payload = { ...briefing, output_language: outputLanguage, ...(versions.length && { knowledge_versions: versions }) };
      const stored = await this.database.meetingBriefing.updateMany({
        where: { ...where, updatedAt: { gt: new Date(Date.now() - LEASE_MS) } },
        data: { status: "ready", payload: JSON.parse(JSON.stringify(payload)) as Prisma.InputJsonValue },
      });
      if (stored.count) outcome = "ok";
    } catch {
      outcome = this.shutdown.signal.aborted ? "skipped" : signal.aborted ? "timeout" : "error";
      await this.database.meetingBriefing.updateMany({ where, data: {
        status: "failed", error: GENERATION_ERROR,
      } });
    } finally {
      const duration_ms = Date.now() - startedAt;
      observeStage("briefing_generation", outcome, duration_ms);
      const event = { event: "briefing_generation", outcome, duration_ms, ...operationLogFields() };
      if (outcome === "error" || outcome === "timeout") this.logger.warn(event);
      else this.logger.debug(event);
    }
  }
}

import { Injectable, Logger, type OnModuleDestroy, type OnModuleInit } from "@nestjs/common";
import { type AutoPreparation, type Prisma } from "@prisma/client";
import { createHash, randomUUID } from "node:crypto";
import { AppConfigService } from "../config/app-config.service";
import { DatabaseService } from "../database/database.service";
import { GoogleCalendarService, type GoogleCalendarEvent } from "../google/google-calendar.service";
import { CALENDAR_READ_SCOPE, CALENDAR_WRITE_SCOPE } from "../google/google-provider.service";
import { AutoPreparationSources } from "./auto-preparation-sources";

type Job = Pick<AutoPreparation, "source" | "account" | "userId" | "externalId" | "attempts" | "claim" | "status" | "expiresAt" | "briefingId">;
const minute = 60_000;


@Injectable()
export class AutomaticPreparationWorker implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger(AutomaticPreparationWorker.name);
  private timers: NodeJS.Timeout[] = [];
  private scanning?: Promise<void>;
  private working?: Promise<void>;
  private stopped = false;

  constructor(private readonly db: DatabaseService, private readonly config: AppConfigService,
    private readonly calendar: GoogleCalendarService, private readonly sources: AutoPreparationSources) {}

  wake() {
    if (!this.config.autoPreparationEnabled) return Promise.resolve();
    if (this.stopped) return Promise.resolve();
    return this.working ??= this.processNext().finally(() => { this.working = undefined; });
  }

  onModuleInit() {
    if (!this.config.autoPreparationEnabled) return;
    this.timers = [
      setInterval(() => {
        this.scanning ??= this.discover().catch(() => this.log.warn("Automatic calendar scan failed"))
          .finally(() => { this.scanning = undefined; });
      }, 3000),
      setInterval(() => {
        void this.wake().catch(() => this.log.warn("Automatic preparation polling failed"));
      }, 1000),
    ];
    this.timers.forEach(timer => timer.unref());
  }

  async onModuleDestroy() {
    this.stopped = true;
    this.timers.forEach(clearInterval);
    await Promise.allSettled([this.scanning, this.working]);
  }

  async discover() {
    const now = new Date();
    const end = new Date(now.getTime() + this.config.autoPreparationLookaheadMinutes * minute);
    const scanToken = randomUUID();
    const scan = await this.db.$executeRaw`UPDATE context_scan_schedule
      SET next_at=clock_timestamp()+${this.config.autoPreparationScanSeconds}*interval '1 second'
      WHERE id=1 AND next_at<=clock_timestamp()`;
    if (scan) {
      await this.db.$executeRaw`DELETE FROM auto_preparations WHERE expires_at < now() - interval '1 day'`;
      // Browser clients may save a scheduled meeting directly, without a Google event ID.
      await this.db.$executeRaw`INSERT INTO auto_preparations (user_id,source,external_id,revision,expires_at)
        SELECT m.user_id,'local',m.id::text,m.updated_at::text,m.scheduled_at FROM meetings m
        WHERE m.status='draft' AND m.origin_key IS NULL AND m.scheduled_at BETWEEN ${now} AND ${end}
          AND NOT EXISTS (SELECT 1 FROM calendar_publications p WHERE p.meeting_id=m.id)
          AND NOT EXISTS (SELECT 1 FROM auto_preparations j WHERE j.meeting_id=m.id AND j.source<>'local')
        ON CONFLICT (user_id,source,account,external_id) DO UPDATE SET revision=excluded.revision,
          expires_at=excluded.expires_at, status='queued', attempts=0, next_at=now(), claim=NULL, briefing_id=NULL
        WHERE auto_preparations.revision <> excluded.revision`;
      // Materials and source edits can remove a briefing after preparation completed.
      await this.db.$executeRaw`UPDATE auto_preparations j SET status='queued', next_at=now(), attempts=0,
        briefing_id=NULL, claim=NULL FROM meetings m
        WHERE j.meeting_id=m.id AND m.user_id=j.user_id AND m.status='draft' AND j.status='done' AND j.expires_at>now()
          AND NOT EXISTS (SELECT 1 FROM meeting_briefings b WHERE b.meeting_id=m.id)`;
    }
    const accounts = await this.db.$queryRaw<{user_id:string;google_sub:string}[]>`
      UPDATE google_connections SET next_preparation_scan=clock_timestamp()+interval '2 minutes',preparation_scan_token=${scanToken}::uuid
      WHERE user_id IN (SELECT user_id FROM google_connections WHERE next_preparation_scan<=now()
        AND (calendar_not_before IS NULL OR calendar_not_before<=now())
        AND (scopes ? ${CALENDAR_READ_SCOPE} OR scopes ? ${CALENDAR_WRITE_SCOPE})
        ORDER BY next_preparation_scan,user_id LIMIT 4 FOR UPDATE SKIP LOCKED)
      RETURNING user_id,google_sub`;
    await Promise.all(accounts.map(async ({user_id, google_sub}) => {
      try {
        const events = new Map<string,GoogleCalendarEvent>();
        let pageToken: string | undefined;
        const seen = new Set<string>();
        do {
          const page = await this.calendar.listEvents(user_id, { time_min: now.toISOString(), time_max: end.toISOString(),
            limit: 100, page_token: pageToken }, true);
          if (page.status !== "ready") return;
          for (const event of page.events) {
            const start = new Date(event.start);
            if (!event.all_day && event.status === "confirmed" && start >= now && start <= end) {
              events.set(event.id,event);
            }
          }
          pageToken = page.next_page_token ?? undefined;
          if (!pageToken) break;
          if (seen.has(pageToken)) return;
          seen.add(pageToken);
          const renewed = await this.db.$executeRaw`UPDATE google_connections
            SET next_preparation_scan=clock_timestamp()+interval '2 minutes'
            WHERE user_id=${user_id}::uuid AND google_sub=${google_sub} AND preparation_scan_token=${scanToken}::uuid`;
          if (!renewed) return;
        } while (!this.stopped);
        if (this.stopped) return;
        await this.db.$transaction(async tx => {
          // Only reconcile complete results from the current account and scan lease.
          const locked = await tx.$queryRaw<{user_id:string}[]>`SELECT user_id FROM google_connections
            WHERE user_id=${user_id}::uuid AND google_sub=${google_sub} AND preparation_scan_token=${scanToken}::uuid FOR SHARE`;
          if (!locked.length) return;
          // Lock jobs before their briefing rows, matching the worker's final commit.
          await tx.$queryRaw`SELECT external_id FROM auto_preparations WHERE user_id=${user_id}::uuid AND source='google'
            AND account=${google_sub} AND (expires_at BETWEEN ${now} AND ${end} OR external_id=ANY(${[...events.keys()]}::text[]))
            ORDER BY external_id FOR UPDATE`;
          const missing = await tx.autoPreparation.findMany({where:{userId:user_id, source:"google", account:google_sub,
            expiresAt:{gte:now,lte:end}, status:{not:"withdrawn"}, externalId:{notIn:[...events.keys()]} }});
          for (const job of missing) {
            await this.clearCalendarBriefing(tx,job.meetingId,job.briefingId);
            await tx.autoPreparation.updateMany({where:{userId:user_id,source:"google",account:google_sub,externalId:job.externalId},
              data:{status:"withdrawn",claim:null,briefingId:null}});
          }
          for (const event of events.values()) await this.enqueueEvent(tx,user_id,google_sub,event);
        }, {timeout:30_000});
      } catch { this.log.warn("Could not discover meetings for a connected calendar"); }
      finally {
        await this.db.$executeRaw`UPDATE google_connections SET preparation_scan_token=NULL,
          next_preparation_scan=clock_timestamp()+${this.config.autoPreparationScanSeconds}*interval '1 second'
          WHERE user_id=${user_id}::uuid AND google_sub=${google_sub} AND preparation_scan_token=${scanToken}::uuid`;
      }
    }));
  }

  private async clearCalendarBriefing(tx: Prisma.TransactionClient, meetingId: string | null, briefingId: string | null) {
    if (meetingId && briefingId) await tx.meetingBriefing.deleteMany({where:{meetingId,id:briefingId}});
  }

  private async enqueueEvent(tx: Prisma.TransactionClient, userId: string, account: string, event: GoogleCalendarEvent) {
    const start = new Date(event.start);
    const revision = createHash("sha256").update(JSON.stringify([event.updated_at,event.start,event.title,
      event.participants.map(p => [p.email,p.person_id]).sort()])).digest("hex");
    const old = await tx.autoPreparation.findUnique({where:{userId_source_account_externalId:{userId,source:"google",account,externalId:event.id}}});
    if (old?.revision === revision && old.status !== "withdrawn") return;
    if (old) await this.clearCalendarBriefing(tx,old.meetingId,old.briefingId);
    await tx.$executeRaw`INSERT INTO auto_preparations (user_id,source,account,external_id,revision,expires_at)
      VALUES (${userId}::uuid,'google',${account},${event.id},${revision},${start})
      ON CONFLICT (user_id,source,account,external_id) DO UPDATE SET revision=excluded.revision,expires_at=excluded.expires_at,
        status='queued', attempts=0, next_at=now(), claim=NULL, briefing_id=NULL
      WHERE auto_preparations.revision <> excluded.revision OR auto_preparations.status='withdrawn'`;
  }

  async processNext() {
    const claim = randomUUID();
    const [job] = await this.db.$queryRaw<Job[]>`UPDATE auto_preparations t
      SET status=CASE WHEN status IN ('waiting','monitoring') THEN 'monitoring' ELSE 'running' END,claim=${claim}::uuid,next_at=now()+interval '5 minutes'
      WHERE (user_id,source,account,external_id) IN (
        SELECT user_id,source,account,external_id FROM auto_preparations j
        WHERE next_at<=now() AND (j.source<>'google' OR j.status IN ('waiting','monitoring') OR NOT EXISTS (
          SELECT 1 FROM google_connections g WHERE g.user_id=j.user_id AND g.google_sub=j.account
          AND g.calendar_not_before>now()
        )) AND (
          (status IN ('queued','running','done','failed') AND expires_at>now()) OR
          status IN ('waiting','monitoring'))
        ORDER BY next_at, expires_at LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING status,source,account,user_id AS "userId",external_id AS "externalId",attempts,claim,
        expires_at AS "expiresAt",briefing_id AS "briefingId"`;
    if (!job) return;
    const where = { userId: job.userId, source:job.source, account:job.account, externalId:job.externalId, claim };
    try {
      if (job.status === "monitoring" && job.briefingId) {
        const b = await this.db.meetingBriefing.findUnique({ where:{id:job.briefingId},select:{status:true,updatedAt:true} });
        if (!b || b.status === "ready") {
          // A missing ID was invalidated or replaced by a newer user action.
          await this.db.autoPreparation.updateMany({where,data:{status:"done",claim:null,attempts:0,
            nextAt:new Date(Date.now()+this.config.contextRefreshSeconds*1000)}});
          return;
        }
        if (b.status === "failed" || (b.status === "processing" && Date.now()-b.updatedAt.getTime()>90_000)) {
          throw new Error("Briefing generation failed");
        }
        await this.db.autoPreparation.updateMany({where,data:{status:"waiting",claim:null,nextAt:new Date(Date.now()+10_000)}});
        return;
      }
      await this.prepare(job, claim);
    } catch {
      const attempts = Math.min(20, job.attempts+1);
      const retry = job.expiresAt.getTime()>Date.now();
      await this.db.autoPreparation.updateMany({where,data:{status:retry ? "queued" : "failed",attempts,claim:null,
        nextAt:new Date(Date.now()+Math.min(300_000,15_000*2**(attempts-1)))}});
      if (!retry) this.log.warn("Meeting expired before automatic preparation completed");
    }
  }

  private async prepare(job: Job, claim: string) {
    if (job.source === "google") {
      const from = new Date();
      return this.sources.calendarEvent(job.userId,job.externalId,{googleSub:job.account,from,
        to:new Date(from.getTime()+this.config.autoPreparationLookaheadMinutes*minute)},claim);
    }
    if (job.source === "telegram") return this.sources.acceptedSuggestion(job.userId,job.externalId,claim);
    return this.sources.localMeeting(job.userId,job.externalId,new Date(),new Date(Date.now()+this.config.autoPreparationLookaheadMinutes*minute),claim);
  }
}

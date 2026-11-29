import { processGroupVoice } from "./group-voice-enrollment";
import type { SpeakerCalibration } from "../assistant/speaker-calibration";
import { BadRequestException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, PayloadTooLargeException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { consensus } from "../assistant/voice-consensus";
import { observeStage, type StageOutcome } from "../common/metrics";
import { createHash, randomUUID } from "node:crypto";
import { AppConfigService } from "../config/app-config.service";
import { DatabaseService } from "../database/database.service";
import { SpeakerProfileService } from "../people/speaker-profile.service";
import { invitationText } from "./invitation-text";
import { TelegramClientService } from "./telegram-client.service";

type Candidate = { message: number; hash: string; profile: SpeakerCalibration };
type Claim = { session_id: string; chat_id: string; user_id: string; token: string; before_id: number | null;
  dialog_cursor: string | null; person_id: string | null; attempts: number; voice_candidates: Candidate[] };
type Person = { id: string; enrolled: boolean };
type Tx = Prisma.TransactionClient;

const scope = Prisma.sql`FROM telegram_selected_enrollments j
  JOIN telegram_selected_chats g USING(session_id,chat_id)
  JOIN telegram_sessions s ON s.id=g.session_id
  JOIN auth_identities a ON a.provider='telegram' AND a.subject=s.telegram_user->>'id'
  JOIN app_users u ON u.id=a.user_id`;
const active = Prisma.sql`s.revoked_at IS NULL AND s.expires_at>clock_timestamp() AND j.chat_id<>a.subject
  AND (u.personal_telegram_enabled IS NULL OR (u.personal_telegram_enabled AND s.app_owner_id=u.id))`;

@Injectable()
export class SelectedEnrollmentWorker implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(SelectedEnrollmentWorker.name);
  private timer?: NodeJS.Timeout;
  private running?: Promise<void>;
  private stopped = false;

  constructor(private readonly db: DatabaseService, private readonly telegram: TelegramClientService,
    private readonly profiles: SpeakerProfileService, private readonly config: AppConfigService) {}

  onApplicationBootstrap() {
    if (!this.telegram.contextSyncConfigured) return;
    const poll = () => {
      if (this.running || this.stopped) return;
      this.running = this.drain().catch(() => this.logger.warn("Selected Telegram contact sync will retry"))
        .finally(() => { this.running = undefined; });
    };
    this.timer = setInterval(poll, this.config.telegramContextPollMs);
    this.timer.unref();
    poll();
  }

  async onModuleDestroy() {
    this.stopped = true;
    clearInterval(this.timer);
    await this.running;
  }

  private async drain() {
    while (!this.stopped && await this.runOnce()) { /* One page per claim. */ }
  }

  private async claim() {
    const [job] = await this.db.$queryRaw<Claim[]>`WITH due AS (
      SELECT j.session_id,j.chat_id,u.id AS user_id ${scope}
      WHERE ${active} AND j.next_at<=statement_timestamp()
      ORDER BY j.next_at,j.session_id,j.chat_id LIMIT 1 FOR UPDATE OF j SKIP LOCKED
    ) UPDATE telegram_selected_enrollments j SET token=${randomUUID()}::uuid,
      next_at=clock_timestamp()+${this.config.telegramContextLeaseMs}*interval '1 millisecond'
      FROM due WHERE (j.session_id,j.chat_id)=(due.session_id,due.chat_id) RETURNING j.*,due.user_id`;
    return job;
  }

  private async authorized(tx: Tx, job: Claim, lock = false) {
    const rows = await tx.$queryRaw<unknown[]>`SELECT 1 ${scope}
      WHERE ${active} AND u.id=${job.user_id}::uuid AND j.session_id=${job.session_id}::uuid AND j.chat_id=${job.chat_id}
        AND j.token=${job.token}::uuid AND j.next_at>clock_timestamp()
      ${lock ? Prisma.sql`FOR UPDATE OF u,j FOR SHARE OF g,s,a` : Prisma.empty}`;
    return rows.length > 0;
  }

  private async linked(tx: Tx, job: Claim) {
    const [person] = await tx.$queryRaw<Person[]>`SELECT p.id,p.speaker_profiles ? ${this.profiles.modelId} AS enrolled
      FROM people_identities i JOIN people p ON (p.user_id,p.id)=(i.user_id,i.person_id)
      WHERE i.user_id=${job.user_id}::uuid AND i.provider='telegram' AND i.external_id=${job.chat_id}
      FOR SHARE OF i`;
    return person;
  }

  private async checkpoint(tx: Tx, job: Claim, delay: number | null, before: number | null = null, cursor: string | null = null, candidates: Candidate[] = []) {
    await tx.$executeRaw`UPDATE telegram_selected_enrollments SET token=NULL,attempts=0,before_id=${before},
      voice_candidates=${JSON.stringify(candidates)}::jsonb,dialog_cursor=${cursor},next_at=clock_timestamp()+${delay}::float8*interval '1 millisecond'
      WHERE session_id=${job.session_id}::uuid AND chat_id=${job.chat_id} AND token=${job.token}::uuid`;
  }

  // Serialize person creation with invitation acceptance. All Telegram and audio processing happens outside this transaction.
  private async person(job: Claim, name?: string | null) {
    return this.db.$transaction(async tx => {
      if (!await this.authorized(tx,job,true)) return { stop: true };
      let person = await this.linked(tx,job);
      if (person?.enrolled || (job.person_id && person?.id !== job.person_id)) {
        await this.checkpoint(tx,job,null);
        return { stop: true };
      }
      if (!person && name) {
        const id = randomUUID();
        await tx.person.create({data:{id,userId:job.user_id,name:invitationText(name,120)}});
        await tx.personIdentity.create({data:{userId:job.user_id,provider:"telegram",externalId:job.chat_id,personId:id}});
        person = {id,enrolled:false};
      }
      if (person && job.person_id !== person.id) {
        await tx.$executeRaw`UPDATE telegram_selected_enrollments SET person_id=${person.id}::uuid
          WHERE session_id=${job.session_id}::uuid AND chat_id=${job.chat_id} AND token=${job.token}::uuid`;
      }
      return { stop: false, id: person?.id };
    });
  }

  async runOnce() {
    const job = await this.claim();
    if (!job) return processGroupVoice(this.db,this.telegram,this.profiles);
    const start = Date.now();
    let outcome: StageOutcome = "skipped";
    let sampleCount = 0;
    try {
      const initial = await this.person(job);
      if (initial.stop) return true;
      if (initial.id) job.person_id = initial.id;
      const page = await this.telegram.readEnrollmentPage(job.session_id,job.chat_id,job.before_id,
        () => this.authorized(this.db,job),job.dialog_cursor,Boolean(initial.id));
      const person = await this.person(job,page.skip ? undefined : page.name);
      if (person.stop) return true;
      const samples = job.voice_candidates.filter(sample => sample.profile.model === this.profiles.modelId);
      if (person.id && page.audio && page.before !== null && !page.skip) {
        const hash = createHash("sha256").update(page.audio).digest("hex");
        if (!samples.some(sample => sample.message === page.before || sample.hash === hash)) {
          try {
            const profile = await this.profiles.buildAudioProfile(page.audio);
            samples.push({message: page.before, hash, profile});
          } catch (error) {
            if (!(error instanceof BadRequestException || error instanceof PayloadTooLargeException)) throw error;
          }
        }
      }
      sampleCount = samples.length;
      await this.db.$transaction(async tx => {
        if (!await this.authorized(tx,job,true)) return;
        if (page.skip) return this.checkpoint(tx,job,null);
        const more = samples.length < 10 && ((!initial.id && Boolean(person.id)) || page.before !== null || (!page.name && Boolean(page.dialogCursor)));
        if (more) {
          await this.checkpoint(tx,job,0,page.before,page.dialogCursor,samples);
          outcome = "ok";
          return;
        }
        const profile = consensus(samples.map(sample => sample.profile), 5);
        if (profile && person.id && (await this.linked(tx,job))?.id === person.id) {
          const saved = await this.profiles.saveIfAbsent(tx,job.user_id,person.id,profile);
          await this.checkpoint(tx,job,null);
          outcome = saved ? "ok" : "skipped";
          return;
        }
        // Start the next scan from the newest messages, so an ambiguous group can age out.
        await this.checkpoint(tx,job,this.config.telegramEnrollmentRescanMs);
      });
    } catch (error) {
      outcome = "retry";
      const flood = Number((error as {seconds?:number})?.seconds);
      const delay = Math.max(Math.min(1800,5 * 2 ** Math.min(job.attempts,9)),Number.isSafeInteger(flood) ? flood : 0);
      await this.db.$transaction(async tx => {
        const updated = await tx.$executeRaw`UPDATE telegram_selected_enrollments SET token=NULL,attempts=least(20,attempts+1),
          next_at=clock_timestamp()+${delay}*interval '1 second'
          WHERE session_id=${job.session_id}::uuid AND chat_id=${job.chat_id} AND token=${job.token}::uuid`;
        if (updated && Number.isSafeInteger(flood) && flood > 0) {
          await tx.$executeRaw`UPDATE telegram_selected_enrollments
            SET next_at=greatest(next_at,clock_timestamp()+${flood}*interval '1 second')
            WHERE session_id=${job.session_id}::uuid AND next_at IS NOT NULL AND token IS NULL`;
        }
      });
    } finally {
      const duration_ms = Date.now() - start;
      observeStage("telegram_voice_enrollment", outcome, duration_ms);
      this.logger.log({event:"telegram_voice_enrollment", operation_id:job.token, outcome, duration_ms, sample_count:sampleCount});
    }
    return true;
  }
}

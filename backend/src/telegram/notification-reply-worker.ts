import { replyFailure } from "./reply-diagnostics";
import { ConflictException, Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy, ServiceUnavailableException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { observeStage } from "../common/metrics";
import { DatabaseService } from "../database/database.service";
import { OpenRouterService } from "../llm/openrouter.service";
import { GroupNotificationReplies } from "./group-notification-replies";
import { TelegramReplyService } from "./telegram-reply.service";

type Source={id:string;user_id:string;person_id:string|null;grant_id:string;message_id:number;revision:string};
export type CachedReplies={id:string;text:string;options?:string[];status:string};

@Injectable()
export class NotificationReplyWorker implements OnApplicationBootstrap,OnModuleDestroy {
  private readonly log=new Logger(NotificationReplyWorker.name);
  private timer?:NodeJS.Timeout;
  private active=new Set<Promise<unknown>>();
  constructor(private db:DatabaseService,private llm:OpenRouterService,private replies:TelegramReplyService,private groups:GroupNotificationReplies) {}

  onApplicationBootstrap() {
    if (!this.llm.isConfigured()) return;
    const poll=()=>{
      if (this.active.size>=3) return;
      const work=this.runOnce().catch(()=>this.log.warn({event:"notification_reply_poll",outcome:"error"}))
        .finally(()=>this.active.delete(work));
      this.active.add(work);
    };
    this.timer=setInterval(poll,500);this.timer.unref();poll();
  }
  async onModuleDestroy(){clearInterval(this.timer);await Promise.allSettled(this.active);}

  async runOnce(id?:string) {
    const token=randomUUID();
    const [job]=await this.db.$queryRaw<Source[]>`WITH pending AS (
      SELECT s.* FROM telegram_notification_reply_jobs j JOIN telegram_reply_notification_sources s
      ON j.id=s.id AND j.revision=s.revision AND j.person_id IS NOT DISTINCT FROM s.person_id WHERE NOT s.dismissed AND j.due<=clock_timestamp()
      ${id?Prisma.sql`AND j.id=${id}::uuid`:Prisma.empty}
      ORDER BY j.due,j.id LIMIT 1 FOR UPDATE OF j SKIP LOCKED)
      UPDATE telegram_notification_reply_jobs j SET token=${token}::uuid,due=now()+interval '2 minutes'
      FROM pending WHERE j.id=pending.id RETURNING pending.*`;
    if (!job) return false;
    const start=Date.now();
    let outcome:"ok"|"retry"|"skipped"="retry";
    // Long histories may require more than one model call.
    const renew=setInterval(()=>{void this.db.$executeRaw`UPDATE telegram_notification_reply_jobs SET due=now()+interval '2 minutes'
      WHERE id=${job.id}::uuid AND token=${token}::uuid`.catch(()=>{});},30000);
    try {
      const draft=job.person_id ? await this.replies.draft(job.user_id,job.person_id,job.grant_id,job.message_id,true)
        : await this.groups.options(job.user_id,job.id);
      const count=await this.db.$executeRaw`UPDATE telegram_notification_reply_jobs j SET result=${JSON.stringify(draft)}::jsonb,
        due=NULL,token=NULL FROM telegram_reply_notification_sources s WHERE j.id=${job.id}::uuid AND j.id=s.id
        AND NOT s.dismissed AND s.revision=j.revision AND j.person_id IS NOT DISTINCT FROM s.person_id AND j.token=${token}::uuid`;
      outcome=count?"ok":"skipped";
    } catch (error) {
      this.log.warn({event:"telegram_reply_generation_failed",notification_id:job.id,operation_id:token,...replyFailure(error)});
      await this.db.$executeRaw`UPDATE telegram_notification_reply_jobs SET token=NULL,
        attempts=least(attempts+1,10),due=now()+least(300,5*power(2,attempts))*interval '1 second'
        WHERE id=${job.id}::uuid AND token=${token}::uuid`;
    } finally {
      clearInterval(renew);
      const duration_ms=Date.now()-start;observeStage("telegram_notification_generation",outcome,duration_ms);
      this.log.log({event:"telegram_notification_generation",outcome,duration_ms,operation_id:token});
    }
    return true;
  }

  async options(user:string,id:string,revision:string):Promise<CachedReplies>{
    await this.db.$executeRaw`SELECT queue_notification_replies(${id}::uuid)`;
    const deadline=Date.now()+120000;
    do {
      const [row]=await this.db.$queryRaw<{result:CachedReplies|null;retry:boolean;due:boolean}[]>`
        SELECT j.result,(j.attempts>0 AND j.token IS NULL AND j.due>now()) AS retry,j.due<=now() AS due
        FROM telegram_notification_reply_jobs j JOIN telegram_reply_notification_sources s ON s.id=j.id AND s.revision=j.revision AND j.person_id IS NOT DISTINCT FROM s.person_id
        WHERE j.id=${id}::uuid AND s.user_id=${user}::uuid AND s.revision=${revision} AND NOT s.dismissed`;
      if (!row) throw new ConflictException("Notification changed or was dismissed");
      if (row.result) return row.result;
      if (row.retry || !this.llm.isConfigured()) break;
      if (row.due && await this.runOnce(id)) continue;
      await sleep(300);
    } while (Date.now()<deadline);
    throw new ServiceUnavailableException("Reply options are being prepared");
  }
}

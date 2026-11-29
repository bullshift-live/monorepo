import { GlassesPreferencesService, telegramAlertEligible } from "../notifications/glasses-preferences.service";
import { replyFailure } from "./reply-diagnostics";
import { NotificationReplyWorker, type CachedReplies } from "./notification-reply-worker";
import { GroupNotificationReplies } from "./group-notification-replies";
import { from, timer, concatMap, exhaustMap, map, takeUntil } from "rxjs";
import { AuthService } from "../auth/auth.service";
import { observeStage, type Stage } from "../common/metrics";
import { BadRequestException, Body, Controller, Get, Header, NotFoundException, Logger, Sse, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { ReadAccessGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { uuidField, record, stringField } from "../common/validation";
import { RateLimitService } from "../common/rate-limit.service";
import { DatabaseService } from "../database/database.service";
import { TelegramSessionStore } from "./telegram-session.store";
import { TelegramReplyService } from "./telegram-reply.service";

type Notification = {id:string; grant_id:string; message_id:number; person_id:string|null; name:string; text:string; revision:string; result:CachedReplies|null; sent_at:Date};
@Controller("api/glasses/telegram-notifications")
@UseGuards(ReadAccessGuard)
export class GlassesNotificationsController {
  private readonly log=new Logger(GlassesNotificationsController.name);
  constructor(private readonly auth:AuthService, private readonly db:DatabaseService, private readonly sessions:TelegramSessionStore, private readonly replies:TelegramReplyService, private readonly limits:RateLimitService, private readonly groups:GroupNotificationReplies, private readonly prepared:NotificationReplyWorker, private readonly preferences:GlassesPreferencesService) {}

  private async available(user:string,id?:string, delivered?:Set<string>, since?:Date, filter = Prisma.empty) {
    const rows=await this.db.$queryRaw<Notification[]>`SELECT s.id,s.grant_id,s.message_id,s.person_id,s.name,s.text,s.sent_at,s.revision,j.result
      FROM telegram_reply_notification_sources s LEFT JOIN telegram_notification_reply_jobs j ON j.id=s.id AND j.revision=s.revision AND j.person_id IS NOT DISTINCT FROM s.person_id
      WHERE s.user_id=${user}::uuid ${filter} AND ${id ? Prisma.sql`s.id=${id}::uuid` : Prisma.sql`NOT s.dismissed`}
      ${since ? Prisma.sql`AND s.sent_at >= ${since}` : Prisma.empty}
      ${delivered?.size ? Prisma.sql`AND NOT (s.id=ANY(${[...delivered]}::uuid[]))` : Prisma.empty}
      ORDER BY s.created_at,s.id LIMIT 30`;
    return rows.map(({result,...n})=>({...n,quick_replies:(result?.options ?? []).map((text,index)=>({key:"option_"+index,text}))}));
  }

  private async item(user:string,id:string) {
    const [item] = await this.available(user,uuidField(id,"notification_id"));
    if (!item) throw new NotFoundException("Notification unavailable");
    return item;
  }

  @Get() @Header("Cache-Control","no-store")
  async list(@Req() req:PrincipalRequest) { return {items:await this.available(req.auth.userId)}; }

  // Reconnects replay unread items. Check the bearer again on each poll so a revoked
  // pair cannot keep receiving messages through an already-open event stream.
  @Sse("stream")
  stream(@Req() req:PrincipalRequest, @Query("since") start?:string, @Query("sync") sync?:string, @Query("include_muted") includeMuted?:string) {
    const since=start === undefined ? undefined : new Date(start);
    if (since && !Number.isFinite(since.getTime())) throw new BadRequestException("Invalid notification start time");
    if (sync==="1") {
      if (!since) throw new BadRequestException("Missing glasses session start time");
      const delivered = new Map<string,string>();
      const version = (row:{revision:string;person_id:string|null}) => JSON.stringify([row.revision,row.person_id]);
      let lastMembership: string | undefined;
      let snapshotIds: Set<string> | undefined;
      return timer(0,2000).pipe(exhaustMap(async () => {
        const principal = await this.auth.resolve(req.headers.authorization,true,false);
        const connected = Boolean(await this.sessions.latestLinkedSessionId(principal.userId));
        const preferences = await this.preferences.get(principal.userId);
        const pending = connected ? await this.db.$queryRaw<{id:string;chat_id:string;sent_at:Date;revision:string;person_id:string|null}[]>`SELECT id,chat_id,sent_at,revision,person_id FROM telegram_reply_notification_sources
          WHERE user_id=${principal.userId}::uuid AND NOT dismissed AND sent_at>=${since} ORDER BY id` : [];
        const alertEligibleIds = pending.filter(row => telegramAlertEligible(preferences, row.chat_id, row.sent_at)).map(row => row.id);
        const ids = includeMuted === "1" ? pending.map(row => row.id) : alertEligibleIds;
        const eligible = new Set(alertEligibleIds);
        snapshotIds ??= new Set(ids);
        const inbox = {ids, connected, alertEligibleIds, notificationsEnabled: preferences.enabled};
        const membership = JSON.stringify(inbox);
        const events: {type:string;data:object}[] = [];
        if (membership !== lastMembership) {
          const active = new Set(ids);
          for (const id of delivered.keys()) if (!active.has(id)) delivered.delete(id);
          events.push({type:"telegram.inbox",data:inbox});
          lastMembership = membership;
        }
        const changed = pending.filter(row => (includeMuted === "1" || eligible.has(row.id)) && delivered.get(row.id) !== version(row)).map(row => row.id);
        if (changed.length) {
          const rows = await this.available(principal.userId,undefined,undefined,since,Prisma.sql`AND s.id=ANY(${changed}::uuid[])`);
          for (const item of rows) {
            const edit = delivered.has(item.id);
            delivered.set(item.id,version(item));
            const alertEligible = eligible.has(item.id);
            events.push({type:"telegram.message",data:{...item, alertEligible, alert:alertEligible && !edit && !snapshotIds.has(item.id)}});
          }
        }
        return events;
      }),concatMap(events=>from(events)),takeUntil(timer(300000)));
    }
    const known=new Set<string>();
    return timer(0,2000).pipe(exhaustMap(async()=>{
      const principal=await this.auth.resolve(req.headers.authorization,true,false);
      const prefs = await this.preferences.get(principal.userId);
      if (!prefs.enabled || !prefs.telegramEnabled) return [];
      const allowedChats = prefs.telegramChatIds === null ? Prisma.empty : Prisma.sql`AND s.chat_id=ANY(${prefs.telegramChatIds}::text[])`;
      const rows=await this.available(principal.userId,undefined,known,since,
        Prisma.sql`AND s.sent_at >= ${new Date(prefs.telegramAlertsSince)} ${allowedChats}`);
      rows.forEach(n=>known.add(n.id));
      return rows;
    }),concatMap(rows=>from(rows)),map(item=>({type:"telegram.message",id:item.id,data:item})),takeUntil(timer(300000)));
  }

  private async measured<T>(stage:Stage,id:string,call:()=>Promise<T>) {
    const start=performance.now();
    let outcome:"ok"|"error"="error";
    try { const value=await call();outcome="ok";return value; }
    catch (error) {
      this.log.warn({event:stage,notification_id:/^[a-f0-9-]{36}$/i.test(id)?id:undefined,...replyFailure(error)});
      throw error;
    } finally {
      const duration_ms=Math.round(performance.now()-start);
      observeStage(stage,outcome,duration_ms);
      this.log.log({event:stage,outcome,duration_ms});
    }
  }

  @Post(":id/options") @Header("Cache-Control","no-store")
  async options(@Req() req:PrincipalRequest,@Param("id") id:string) {
    return this.measured("telegram_notification_options",id,async()=>{
      const user=req.auth.userId;
      this.limits.check("glasses-telegram-options:"+user,12,60000);
      const n=await this.item(user,id);
      const result=await this.prepared.options(user,n.id,n.revision);
      await this.auth.resolve(req.headers.authorization,true,false);
      const current=await this.item(user,id);
      if (current.revision!==n.revision || current.person_id!==n.person_id) throw new NotFoundException("Notification changed");
      return result;
    });
  }

  @Post(":id/reply") @Header("Cache-Control","no-store")
  async reply(@Req() req:PrincipalRequest,@Param("id") id:string,@Body() raw:unknown) {
    return this.measured("telegram_notification_reply",id,async()=>{
      const user=req.auth.userId;
      this.limits.check("glasses-telegram-send:"+user,20,60000);
      const n=await this.item(user,id), body=record(raw);
      let draft:string, text:string;
      if (body.quick_reply!==undefined) {
        const choice=n.quick_replies.find(option=>option.key===body.quick_reply);
        if (!choice || body.revision!==n.revision || body.draft_id!==undefined || body.text!==undefined)
          throw new BadRequestException("Unknown or outdated quick reply");
        text=choice.text;
        if (!n.person_id) return this.groups.send(user,n.id,text);
        draft=(await this.replies.fixedDraft(user,n.person_id,n.grant_id,n.message_id,n.revision,text)).id;
      } else {
        draft=uuidField(body.draft_id,"draft_id");
        text=stringField(body.text,"text",4096);
      }
      if (!n.person_id) return this.groups.send(user,n.id,text,draft);
      const personId=n.person_id;
      const matches=await this.db.$queryRaw`SELECT FROM telegram_reply_drafts WHERE id=${draft}::uuid
        AND grant_id=${n.grant_id}::uuid AND message_id=${n.message_id} AND person_id=${n.person_id}::uuid`;
      if (!(matches as unknown[]).length) throw new BadRequestException("Draft belongs to another notification");
      const result=await this.replies.send(user,personId,draft,text);
      await this.db.$executeRaw`UPDATE telegram_glasses_notifications SET dismissed=true WHERE id=${n.id}::uuid`;
      return result;
    });
  }

  @Post(":id/dismiss")
  async dismiss(@Req() req:PrincipalRequest,@Param("id") id:string) {
    const n=await this.item(req.auth.userId,id);
    if (!n.person_id) await this.db.$executeRaw`UPDATE telegram_group_notification_messages SET dismissed=true WHERE id=${n.id}::uuid`;
    else await this.db.$executeRaw`UPDATE telegram_glasses_notifications SET dismissed=true WHERE id=${n.id}::uuid`;
    return {dismissed:true};
  }
}

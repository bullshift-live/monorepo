import { BadRequestException, Body, Controller, Get, Header, Param, Post, Query, Req, Sse, UseGuards } from "@nestjs/common";
import { concatMap, exhaustMap, from, takeUntil, timer } from "rxjs";
import { AuthGuard, ReadAccessGuard } from "../auth/auth.guard";
import { AuthService } from "../auth/auth.service";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { record, stringField, uuidField } from "../common/validation";
import { GmailApi } from "./gmail-api.service";
import { GmailReader } from "./gmail-reader.service";
import { GmailSync } from "./gmail-sync.service";

@Controller("api/integrations/google/gmail")
@UseGuards(AuthGuard)
export class GmailLabelsController {
  constructor(private readonly api:GmailApi) {}
  @Get("labels") @Header("Cache-Control","no-store")
  labels(@Req() req:PrincipalRequest) {return this.api.labels(req.auth.userId);}
}

@Controller("api/glasses/gmail-notifications")
@UseGuards(ReadAccessGuard)
export class GmailController {
  constructor(private readonly sync:GmailSync,private readonly reader:GmailReader,private readonly auth:AuthService,
    private readonly limits:RateLimitService) {}

  @Get() @Header("Cache-Control","no-store")
  async list(@Req() req:PrincipalRequest) {
    const result = await this.sync.inbox(req.auth.userId,new Date(0));
    return {...result,items:result.items.map(item => ({...item,alert:false}))};
  }

  @Sse("stream")
  stream(@Req() req:PrincipalRequest,@Query("since") value?:string) {
    const since = value ? new Date(value) : new Date(0);
    if (!Number.isFinite(since.getTime())) throw new BadRequestException("Invalid notification window");
    let membership:string | undefined;
    let previous = new Set<string>();
    const connectedAt = Date.now();
    return timer(0,2000).pipe(exhaustMap(async () => {
      const principal = await this.auth.resolve(req.headers.authorization,true,false);
      const {connected,items} = await this.sync.inbox(principal.userId,since);
      await this.auth.resolve(req.headers.authorization,true,false);
      const ids = items.map(i => i.id);
      const state = {connected,ids,alertEligibleIds:items.filter(i=>i.alert).map(i=>i.id)};
      const next = JSON.stringify(state);
      const events:{type:string;data:object}[] = [];
      if (next !== membership) events.push({type:"gmail.inbox",data:state});
      for (const item of items) if (!previous.has(item.id)) events.push({type:"gmail.message",
        data:{...item,alert:membership !== undefined && item.alert && Date.parse(item.sent_at) >= connectedAt}});
      previous = new Set(ids);
      membership = next;
      return events;
    }),concatMap(events=>from(events)),takeUntil(timer(300000)));
  }

  @Get(":id") @Header("Cache-Control","no-store")
  async read(@Req() req:PrincipalRequest,@Param("id") id:string) {
    const result = await this.reader.read(req.auth.userId,uuidField(id,"id"));
    await this.auth.resolve(req.headers.authorization,true,false);
    return result;
  }

  @Post(":id/summary") @Header("Cache-Control","no-store")
  async summary(@Req() req:PrincipalRequest,@Param("id") id:string,@Body() raw:unknown) {
    this.limits.check("gmail-summary:"+req.auth.userId,15,60000);
    const result = await this.reader.summary(req.auth.userId,uuidField(id,"id"),stringField(record(raw).language,"language",16));
    await this.auth.resolve(req.headers.authorization,true,false);
    return result;
  }

  @Post(":id/options") @Header("Cache-Control","no-store")
  async options(@Req() req:PrincipalRequest,@Param("id") id:string) {
    this.limits.check("gmail-options:"+req.auth.userId,12,60000);
    const result = await this.reader.options(req.auth.userId,uuidField(id,"id"));
    await this.auth.resolve(req.headers.authorization,true,false);
    return result;
  }

  @Post(":id/reply") @Header("Cache-Control","no-store")
  reply(@Req() req:PrincipalRequest,@Param("id") id:string,@Body() raw:unknown) {
    this.limits.check("gmail-send:"+req.auth.userId,20,60000);
    const body = record(raw);
    return this.reader.reply(req.auth.userId,uuidField(id,"id"),uuidField(body.draft_id,"draft_id"),stringField(body.text,"text",500));
  }

  @Post(":id/dismiss")
  dismiss(@Req() req:PrincipalRequest,@Param("id") id:string) {return this.reader.dismiss(req.auth.userId,uuidField(id,"id"));}
}

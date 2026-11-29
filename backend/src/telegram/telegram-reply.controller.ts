import { BadRequestException, Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { record, stringField, uuidField } from "../common/validation";
import { TelegramReplyService } from "./telegram-reply.service";

function messageId(value:unknown,max=2147483647) {
  if (typeof value!=="number" || !Number.isSafeInteger(value) || value<1 || value>max)
    throw new BadRequestException("Invalid Telegram message ID");
  return value;
}

@Controller("api/people/:personId/telegram-replies")
@UseGuards(AuthGuard)
export class TelegramReplyController {
  constructor(private readonly replies:TelegramReplyService, private readonly limits:RateLimitService) {}

  @Get() @Header("Cache-Control","no-store")
  list(@Req() req:PrincipalRequest, @Param("personId") person:string, @Query("before") before?:string, @Query("grant_id") grant?:string) {
    return this.replies.list(req.auth.userId,uuidField(person,"person_id"), before===undefined? undefined : messageId(Number(before),2147483648),
      grant===undefined ? undefined : uuidField(grant,"grant_id"));
  }

  @Post("draft") @Header("Cache-Control","no-store")
  draft(@Req() req:PrincipalRequest,@Param("personId") person:string,@Body() raw:unknown) {
    this.limits.check("telegram-reply-draft:"+req.auth.userId,12,60000);
    const body=record(raw);
    return this.replies.draft(req.auth.userId,uuidField(person,"person_id"),uuidField(body.grant_id,"grant_id"),messageId(body.message_id));
  }

  @Get(":id") @Header("Cache-Control","no-store")
  status(@Req() req:PrincipalRequest,@Param("personId") person:string,@Param("id") id:string) {
    return this.replies.status(req.auth.userId,uuidField(person,"person_id"),uuidField(id,"draft_id"));
  }

  @Post(":id/send") @Header("Cache-Control","no-store")
  send(@Req() req:PrincipalRequest,@Param("personId") person:string,@Param("id") id:string,@Body() raw:unknown) {
    this.limits.check("telegram-reply-send:"+req.auth.userId,20,60000);
    return this.replies.send(req.auth.userId,uuidField(person,"person_id"),uuidField(id,"draft_id"),stringField(record(raw).text,"text",4096));
  }
}

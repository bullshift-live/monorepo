import { Body, Controller, Get, Header, Param, Post, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { MemoryChatService } from "./memory-chat.service";

@Controller("api/memory/threads")
@UseGuards(AuthGuard)
export class MemoryController {
  constructor(private readonly chat: MemoryChatService, private readonly limits: RateLimitService) {}

  @Get() @Header("Cache-Control","private, no-store")
  list(@Req() req: PrincipalRequest, @Query("person_id") person?: string) {
    return this.chat.list(req.auth.userId,person);
  }

  @Get(":id") @Header("Cache-Control","private, no-store")
  detail(@Req() req: PrincipalRequest, @Param("id") id: string) {
    return this.chat.detail(req.auth.userId,id);
  }

  @Post(":id/turns") @Header("Cache-Control","private, no-store")
  send(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    this.limits.check("memory-chat:"+req.auth.userId,30,60_000);
    return this.chat.send(req.auth.userId,id,body);
  }
}

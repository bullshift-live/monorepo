import { Body, Controller, Header, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { RateLimitService } from "../common/rate-limit.service";
import { record } from "../common/validation";
import { AuthGuard } from "./auth.guard";
import type { PrincipalRequest } from "./auth.types";
import { BrowserHandoffService } from "./browser-handoff.service";

@Controller("api/auth/browser-handoff")
export class BrowserHandoffController {
  constructor(private readonly handoff: BrowserHandoffService, private readonly limits: RateLimitService) {}

  @Post()
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  create(@Req() request: PrincipalRequest) {
    this.limits.check(`browser-handoff:create:${request.auth.userId}`, 5, 60_000);
    return this.handoff.create(request.auth);
  }

  @Post("claim")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  claim(@Req() request: Request, @Body() body: unknown) {
    this.limits.check(`browser-handoff:claim:${request.ip || "unknown"}`, 5, 60_000);
    return this.handoff.claim(record(body).code);
  }
}

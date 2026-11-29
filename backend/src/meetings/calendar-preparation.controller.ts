import { Body, Controller, Header, Headers, HttpCode, Post, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { AutoPreparationSources } from "./auto-preparation-sources";

@Controller("api/integrations/google/calendar")
@UseGuards(AuthGuard)
export class CalendarPreparationController {
  constructor(private readonly sources: AutoPreparationSources, private readonly limits: RateLimitService) {}

  @Post("prepare") @HttpCode(202) @Header("Cache-Control", "no-store")
  prepare(@Req() req: PrincipalRequest, @Body() input: unknown, @Headers("x-telegram-session") token?: string) {
    const { userId } = req.auth;
    this.limits.check(`briefing:prepare:${userId}`, 10, 60_000);
    return this.sources.selectedCalendar(userId, input, token);
  }
}

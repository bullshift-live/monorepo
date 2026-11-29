import { Body, Controller, Header, HttpCode, Param, Post, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { GoogleCalendarPublishService } from "./google-calendar-publish.service";

@Controller("api/meetings")
@UseGuards(AuthGuard)
export class GoogleCalendarPublishController {
  constructor(private readonly calendar: GoogleCalendarPublishService, private readonly limits: RateLimitService) {}

  @Post(":id/google-calendar")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  async publish(@Req() req: PrincipalRequest, @Param("id") meetingId: string, @Body() body: unknown) {
    this.limits.check(`calendar-publish:${req.auth.userId}`, 15, 60_000);
    return this.calendar.publish(req.auth.userId, meetingId, body);
  }
}

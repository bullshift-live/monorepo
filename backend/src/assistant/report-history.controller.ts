import { Body, Controller, Get, Header, Param, Patch, Query, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { ReportHistoryService } from "./report-history.service";

@Controller("api/meetings/:meetingId/report/sessions")
@UseGuards(AuthGuard)
export class ReportHistoryController {
  constructor(private readonly history: ReportHistoryService, private readonly limits: RateLimitService) {}

  @Get()
  @Header("Cache-Control", "no-store")
  sessions(@Req() req: PrincipalRequest, @Param("meetingId") meetingId: string) {
    return this.history.sessions(req.auth.userId, meetingId);
  }

  @Get(":sessionId/events")
  @Header("Cache-Control", "no-store")
  events(@Req() req: PrincipalRequest, @Param("meetingId") meetingId: string,
    @Param("sessionId") sessionId: string, @Query("after") after = "0") {
    return this.history.events(req.auth.userId, meetingId, sessionId, Number(after));
  }

  @Patch(":sessionId/speaker-labels")
  assign(@Req() req: PrincipalRequest, @Param("meetingId") meetingId: string,
    @Param("sessionId") sessionId: string, @Body() body: unknown) {
    this.limits.check(`report-speaker:${req.auth.userId}`, 30, 60_000);
    return this.history.assign(req.auth.userId, meetingId, sessionId, body);
  }
}

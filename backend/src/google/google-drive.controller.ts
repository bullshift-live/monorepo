import { Body, Controller, Get, Header, HttpCode, Param, Post, Req, UseGuards } from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { GoogleDriveService } from "./google-drive.service";

@Controller("api")
@UseGuards(AuthGuard)
export class GoogleDriveController {
  constructor(private readonly drive: GoogleDriveService, private readonly limits: RateLimitService) {}

  @Get("integrations/google/drive/config")
  @Header("Cache-Control", "no-store")
  config(@Req() req: PrincipalRequest) {
    return this.drive.config(req.auth.userId);
  }

  @Post("meetings/:id/google-drive")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  import(@Req() req: PrincipalRequest, @Param("id") id: string, @Body() body: unknown) {
    this.limits.check(`drive-import:${req.auth.userId}`, 15, 60_000);
    return this.drive.import(req.auth.userId, id, body);
  }
}

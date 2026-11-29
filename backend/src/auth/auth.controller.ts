import { Body, Controller, Delete, Get, Header, HttpCode, Patch, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { RateLimitService } from "../common/rate-limit.service";
import { AuthGuard } from "./auth.guard";
import { AuthService } from "./auth.service";
import type { PrincipalRequest } from "./auth.types";

@Controller("api")
export class AuthController {
  constructor(private readonly auth: AuthService, private readonly limits: RateLimitService) {}

  @Post("auth/telegram")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  telegram(@Body() body: unknown, @Req() request: Request) {
    this.limits.check(`telegram-auth:${request.ip}`, 30, 60000);
    return this.auth.telegram(body);
  }

  @Post("auth/telegram/link")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  @UseGuards(AuthGuard)
  linkTelegram(@Body() body: unknown, @Req() request: PrincipalRequest) {
    this.limits.check(`telegram-link:${request.auth.userId}`, 10, 60000);
    return this.auth.telegram(body, request.auth.userId);
  }

  @Post("auth/logout")
  @HttpCode(200)
  @UseGuards(AuthGuard)
  logout(@Req() request: PrincipalRequest) { return this.auth.logout(request.auth); }

  @Get("me")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  me(@Req() request: PrincipalRequest) { return this.auth.me(request.auth.userId); }

  @Delete("me")
  @HttpCode(204)
  @UseGuards(AuthGuard)
  async deleteAccount(@Req() request: PrincipalRequest) {
    await this.auth.deleteAccount(request.auth.userId);
  }

  @Patch("me/preferences")
  @UseGuards(AuthGuard)
  preferences(@Req() request: PrincipalRequest, @Body() body: unknown) {
    return this.auth.updatePreferences(request.auth.userId, body);
  }
}

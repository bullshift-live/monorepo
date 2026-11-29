import QRCode from "qrcode";
import { AppConfigService } from "../config/app-config.service";
import { returnToWorkspace } from "../common/oauth-return";
import { Body, Controller, Delete, Get, Header, Headers, HttpCode, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Request, Response } from "express";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { oauthPage } from "../common/oauth-page";
import { closeOAuthPopup } from "../common/oauth-popup";
import { record } from "../common/validation";
import { GoogleCalendarService } from "./google-calendar.service";
import { GoogleOAuthService } from "./google-oauth.service";

@Controller("api")
export class GoogleController {
  constructor(
    private readonly oauth: GoogleOAuthService,
    private readonly limits: RateLimitService,
    private readonly calendarEvents: GoogleCalendarService,
    private readonly config: AppConfigService,
  ) {}

  @Post("auth/google/start")
  @Header("Cache-Control", "no-store")
  async start(@Body() input: { companion?: boolean } | undefined, @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    this.limits.check(`google:start:${request.ip}`, 10, 60000);
    return this.flowResponse(await this.oauth.start(input?.companion === true ? "companion_login" : "login", undefined, this.browser(request)), response);
  }

  @Post("auth/google/link")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  async link(@Req() request: PrincipalRequest, @Res({ passthrough: true }) response: Response) {
    this.limits.check(`google:link:${request.auth.userId}`, 10, 60000);
    return this.flowResponse(await this.oauth.start("link", request.auth, this.browser(request)), response);
  }

  @Post("integrations/google/gmail/start")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  async startMailbox(@Req() request: PrincipalRequest, @Res({passthrough:true}) response:Response, @Body() body?: {companion?:boolean; choose_account?:boolean}) {
    this.limits.check(`google:gmail:${request.auth.userId}`,10,60000);
    return this.flowResponse(await this.oauth.start(body?.companion ? "companion_gmail" : "gmail", request.auth, this.browser(request), body?.choose_account === true),response);
  }

  @Post("integrations/google/gmail/companion-result")
  @HttpCode(200)
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  companionMailboxResult(@Req() req:PrincipalRequest,@Body() input:unknown) {
    this.limits.check("google:gmail:result:"+req.auth.userId,60,60000);
    const {poll_token,receipt} = record(input);
    return this.oauth.result(poll_token,req.headers.authorization,undefined,receipt,true);
  }

  @Get("integrations/google/gmail")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  gmailStatus(@Req() request: PrincipalRequest) { return this.oauth.gmailStatus(request.auth.userId); }

  @Put("integrations/google/gmail/knowledge")
  @UseGuards(AuthGuard)
  updateMailboxKnowledge(@Req() req:PrincipalRequest,@Body() input:unknown) {
    return this.oauth.setMailboxKnowledge(req.auth.userId,record(input).enabled);
  }

  @Delete("integrations/google/gmail")
  @UseGuards(AuthGuard)
  disconnectMailbox(@Req() request: PrincipalRequest) { return this.oauth.disconnectMailbox(request.auth.userId); }

  @Post("integrations/google-calendar/connect")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  async calendar(@Req() request: PrincipalRequest, @Res({ passthrough: true }) response: Response, @Body() body?: {choose_account?:boolean}) {
    this.limits.check(`google:calendar:${request.auth.userId}`, 10, 60000);
    return this.flowResponse(await this.oauth.start("calendar", request.auth, this.browser(request), body?.choose_account === true), response);
  }

  @Post("integrations/google-calendar/connect-write")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  async calendarWrite(@Req() request: PrincipalRequest, @Res({ passthrough: true }) response: Response, @Body() body?: {choose_account?:boolean}) {
    this.limits.check(`google:calendar-write:${request.auth.userId}`, 10, 60000);
    return this.flowResponse(await this.oauth.start("calendar_write", request.auth, this.browser(request), body?.choose_account === true), response);
  }

  @Get("auth/google/callback")
  async callback(@Query("state") state: unknown, @Query("code") code: unknown, @Query("error") error: unknown, @Req() request: Request, @Res() response: Response) {
    response.set({ "Cache-Control": "no-store", "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff" });
    const result = await this.oauth.callback(state, code, error, this.browser(request));
    if (result.receipt) {
      const code = result.receipt.match(/.{4}/g)!.join("-");
      if (result.mailbox) {
        response.type("html").send(oauthPage("Google", `<h1>Finish connecting Gmail</h1><p>Enter this one-time code in your Bullshift Companion to connect the mailbox.</p><p><strong>${code}</strong></p>`));
        return;
      }
      const qr = await QRCode.toString("bullshift:google:" + code, { type: "svg", width: 224, margin: 4 });
      response.type("html").send(oauthPage("Bullshift sign-in", `<h1>Finish signing in to Bullshift</h1><p>Scan this QR code in your own Even companion app, or enter the one-time code below.</p>${qr}<p><strong>${code}</strong></p>`));
      return;
    }
    if (returnToWorkspace(response, state, process.env.GOOGLE_REDIRECT_URI, this.config.corsOrigins)) return;
    response.type("html").send(result.status === "ready"
      ? oauthPage("Google", `<p>Authorization confirmed. Return to the app to finish connecting.</p>${closeOAuthPopup(response)}`)
      : oauthPage("Google", "<p>Could not complete authorization. Return to the app and try again.</p>"));
  }

  @Post("auth/google/result")
  @HttpCode(200)
  @Header("Cache-Control", "no-store")
  result(@Req() request: Request, @Body() body: unknown, @Headers("authorization") authorization?: string) {
    this.limits.check(`google:result:${request.ip}`, 60, 60000);
    const { poll_token, receipt } = record(body);
    return this.oauth.result(poll_token, authorization, this.browser(request), receipt);
  }

  @Get("integrations/google-calendar/status")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  status(@Req() request: PrincipalRequest) { return this.oauth.calendarStatus(request.auth.userId); }

  @Put("integrations/google-calendar/live")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  live(@Req() request: PrincipalRequest, @Body() body: unknown) {
    return this.oauth.setCalendarLive(request.auth.userId, record(body).enabled);
  }

  @Get("integrations/google-calendar/events")
  @Header("Cache-Control", "no-store")
  @UseGuards(AuthGuard)
  events(@Req() request: PrincipalRequest, @Query() query: Record<string, unknown>) {
    this.limits.check(`google:calendar:events:${request.auth.userId}`, 30, 60_000);
    return this.calendarEvents.listEvents(request.auth.userId, query);
  }

  @Post("integrations/google/calendar/select")
  @Header("Cache-Control", "no-store")
  @HttpCode(200)
  @UseGuards(AuthGuard)
  selectCalendarEvent(@Req() request: PrincipalRequest, @Body() body: unknown) {
    this.limits.check(`google:calendar:select:${request.auth.userId}`, 20, 60_000);
    return this.calendarEvents.select(request.auth.userId, body);
  }

  @Delete("integrations/google-calendar")
  @UseGuards(AuthGuard)
  disconnect(@Req() request: PrincipalRequest) { return this.oauth.disconnectCalendar(request.auth.userId); }

  private browser(request: Request): string | undefined {
    const values = (request.headers.cookie || "").split(";").map((part) => part.trim()).filter((part) => part.startsWith("google_oauth_browser="));
    if (values.length !== 1) return undefined;
    const value = values[0].slice("google_oauth_browser=".length);
    return /^[A-Za-z0-9_-]{43}$/.test(value) ? value : undefined;
  }

  private flowResponse(flow: Awaited<ReturnType<GoogleOAuthService["start"]>>, response: Response) {
    const { browserSecret, ...body } = flow;
    response.cookie("google_oauth_browser", browserSecret, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.GOOGLE_REDIRECT_URI?.startsWith("https://") || false,
      path: "/api",
      maxAge: 10 * 60000,
    });
    return body;
  }
}

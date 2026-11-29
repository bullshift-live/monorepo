import {
  BadGatewayException, BadRequestException, Body, Controller, Delete, Get, Header, HttpException,
  ConflictException, Param, Post, Put, Query, Req, ServiceUnavailableException, UseGuards,
} from "@nestjs/common";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { record, stringField, uuidField } from "../common/validation";
import { TelegramClientService } from "./telegram-client.service";
import { TelegramCredentialUnreadable, TelegramSessionStore } from "./telegram-session.store";

function chatIds(value: unknown) {
  if (!Array.isArray(value) || value.length > 200) throw new BadRequestException("Select up to 200 chats");
  return [...new Set(value.map(id => stringField(id, "chat_id", 64)))];
}

@Controller("api/integrations/telegram")
@UseGuards(AuthGuard)
export class AccountTelegramController {
  constructor(private readonly telegram: TelegramClientService, private readonly sessions: TelegramSessionStore,
    private readonly limits: RateLimitService) {}

  @Get() @Header("Cache-Control", "no-store")
  async status(@Req() req: PrincipalRequest) {
    const userId = req.auth.userId;
    const state = await this.sessions.accountState(userId);
    const id = await this.sessions.latestLinkedSessionId(userId);
    const configured = this.telegram.contextSyncConfigured;
    let unreadable = false;
    const session = id && configured ? await this.sessions.getById(id).catch(error => {
      if (!(error instanceof TelegramCredentialUnreadable)) throw error;
      unreadable = true;
      return undefined;
    }) : undefined;
    return {
      status: !configured ? "unavailable" : session ? "connected" : (state?.enabled || unreadable) ? "reconnect_required" : "disconnected",
      name: session?.user.username || session?.user.firstName || ((state?.enabled || id) && state?.name) || null,
      can_disconnect: Boolean(state?.enabled || id),
    };
  }

  @Post("send-code")
  async send(@Req() req: PrincipalRequest, @Body() raw: unknown) {
    this.limits.check(`account-telegram-send:${req.auth.userId}`, 5, 600000);
    const phone = stringField(record(raw).phone, "phone", 32);
    if (!/^\+[1-9]\d{5,14}$/.test(phone)) throw new BadRequestException("Invalid phone");
    if (!this.telegram.contextSyncConfigured) throw new ServiceUnavailableException();
    const { generation } = await this.sessions.accountState(req.auth.userId);
    try {
      const { challengeId, delivery } = await this.telegram.sendCode(phone, req.auth.userId, generation);
      return { challenge_id: challengeId, delivery };
    } catch { throw new BadGatewayException("Telegram could not send a code"); }
  }

  @Post("qr") @Header("Cache-Control", "no-store")
  async startQr(@Req() req: PrincipalRequest) {
    const owner = req.auth.userId;
    this.limits.check(`account-telegram-qr:${owner}`, 10, 600000);
    if (!this.telegram.contextSyncConfigured) throw new ServiceUnavailableException();
    const {generation} = await this.sessions.accountState(owner);
    try { return await this.telegram.startQr(owner, generation); }
    catch { throw new BadGatewayException("Telegram QR login unavailable"); }
  }

  @Post("qr/:id/poll") @Header("Cache-Control", "no-store")
  async pollQr(@Req() req: PrincipalRequest, @Param("id") raw: string) {
    const id = uuidField(raw, "challenge_id");
    const abort = new AbortController();
    const close = () => abort.abort();
    req.res?.once("close", close);
    try { return await this.telegram.pollQr(id, req.auth.userId, abort.signal); }
    catch (error) {
      if (error instanceof HttpException) throw error;
      throw new BadGatewayException("Telegram QR verification failed");
    } finally { req.res?.off("close", close); }
  }

  @Delete("qr/:id")
  async cancelQr(@Req() req: PrincipalRequest, @Param("id") raw: string) {
    await this.sessions.cancelChallenge(uuidField(raw, "challenge_id"), req.auth.userId);
    return {status: "cancelled"};
  }

  @Post("verify")
  async verify(@Req() req: PrincipalRequest, @Body() raw: unknown) {
    this.limits.check(`account-telegram-verify:${req.auth.userId}`, 15, 600000);
    const body = record(raw);
    const id = uuidField(body.challenge_id, "challenge_id");
    const password = body.password;
    if (password !== undefined && (typeof password !== "string" || !password.length || password.length > 256)) {
      throw new BadRequestException("Invalid password");
    }
    const code = password === undefined ? stringField(body.code, "code", 8) : "";
    try {
      const result = await this.telegram.verifyCode(id, code, password, req.auth.userId);
      return { status: result.status };
    } catch (error) {
      if (error instanceof HttpException) throw error;
      throw new BadRequestException("Telegram verification failed");
    }
  }

  @Get("dialogs")
  async dialogs(@Req() req: PrincipalRequest, @Query("cursor") cursor = "start") {
    const id = await this.session(req.auth.userId);
    return this.telegram.accountDialogsPage(req.auth.userId, id, cursor);
  }

  @Get("selected-chats")
  async selected(@Req() req: PrincipalRequest) {
    return this.telegram.selectedDialogs(await this.session(req.auth.userId));
  }

  @Put("selected-chats")
  async save(@Req() req: PrincipalRequest, @Body() raw: unknown) {
    const body = record(raw);
    return this.telegram.updateSelectedDialogs(await this.session(req.auth.userId), chatIds(body.chat_ids), chatIds(body.expected_chat_ids), req.auth.userId);
  }

  @Delete()
  async disconnect(@Req() req: PrincipalRequest) {
    const id = await this.sessions.latestLinkedSessionId(req.auth.userId);
    if (id && this.telegram.contextSyncConfigured) {
      // An unreachable provider must not keep its encrypted credential or background grants active.
      await this.telegram.disconnect(id).catch(() => undefined);
    }
    await this.sessions.disconnectAccount(req.auth.userId);
    return { status: "disconnected" };
  }

  private async session(userId: string) {
    const id = await this.sessions.latestLinkedSessionId(userId);
    if (!id) throw new ConflictException("Reconnect Telegram");
    return id;
  }
}

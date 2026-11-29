import { BadRequestException, Body, Controller, Delete, Get, Header, Param, Post, Req, UseGuards } from "@nestjs/common";
import type { Request } from "express";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { DevicesService } from "./devices.service";

@Controller("api/devices")
export class DevicesController {
  constructor(
    private readonly devices: DevicesService,
    private readonly limiter: RateLimitService
  ) {}

  @Post("pairing-codes")
  @Header("Cache-Control", "no-store")
  createPairing(@Req() request: Request, @Body() body: unknown) {
    this.limiter.check(`devices:create:${request.ip || "unknown"}`, 5, 60_000);
    const input = this.input(body);
    return this.devices.createPairing(input.name === undefined ? undefined : input.name as string);
  }

  @Post("pair")
  @UseGuards(AuthGuard)
  pair(@Req() request: PrincipalRequest, @Body() body: unknown) {
    this.limiter.check(`devices:pair-ip:${request.ip || "unknown"}`, 10, 60_000);
    this.limiter.check(`devices:pair-user:${request.auth.userId}`, 10, 60_000);
    return this.devices.pair(request.auth.userId, this.input(body).code);
  }

  @Post("pairing-status")
  @Header("Cache-Control", "no-store")
  pairingStatus(@Req() request: Request, @Body() body: unknown) {
    this.limiter.check(`devices:poll:${request.ip || "unknown"}`, 30, 60_000);
    return this.devices.pairingStatus(this.input(body).poll_token);
  }

  @Get()
  @UseGuards(AuthGuard)
  list(@Req() request: PrincipalRequest) {
    return this.devices.list(request.auth.userId);
  }

  @Delete(":deviceId")
  @UseGuards(AuthGuard)
  revoke(@Req() request: PrincipalRequest, @Param("deviceId") deviceId: string) {
    return this.devices.revoke(request.auth.userId, deviceId);
  }

  private input(value: unknown): Record<string, unknown> {
    if (value === undefined) return {};
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new BadRequestException("Request body must be a JSON object");
    return value as Record<string, unknown>;
  }
}

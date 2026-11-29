import { BadRequestException, Body, Controller, Header, HttpCode, Post, Req, Res } from "@nestjs/common";
import type { Request, Response } from "express";
import { RateLimitService } from "./rate-limit.service";
import { AppConfigService } from "../config/app-config.service";

function allowedReturn(value: unknown, origins: readonly string[], callback: URL): URL | undefined {
  if (typeof value !== "string" || value.length > 2048) return;
  try {
    const url = new URL(value);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password &&
        (url.origin === callback.origin || origins.includes(url.origin))) return url;
  } catch { /* Invalid URL */ }
}

const validState = /^[A-Za-z0-9_-]{43}$/;

@Controller("api/auth/oauth")
export class OAuthReturnController {
  constructor(private readonly config: AppConfigService, private readonly limits: RateLimitService) {}

  @Post("return")
  @HttpCode(204)
  @Header("Cache-Control", "no-store")
  remember(@Body() input: { state?: unknown; provider?: unknown; url?: unknown } | undefined,
    @Req() request: Request, @Res({ passthrough: true }) response: Response) {
    this.limits.check(`oauth:return:${request.ip}`, 20, 60000);
    if (!request.is("application/json")) throw new BadRequestException("Expected JSON");
    const uri = input?.provider === "google" ? process.env.GOOGLE_REDIRECT_URI :
      input?.provider === "gbrain" ? process.env.MCP_OAUTH_REDIRECT_URI : undefined;
    if (!uri || typeof input?.state !== "string" || !validState.test(input.state)) throw new BadRequestException("Invalid authorization flow");
    const callback = new URL(uri);
    const destination = allowedReturn(input.url, this.config.corsOrigins, callback);
    if (!destination) throw new BadRequestException("Invalid workspace URL");
    response.cookie("oauth_return_" + input.state, destination.href, {
      path: callback.pathname, maxAge: 600000, httpOnly: true, sameSite: "lax", secure: callback.protocol === "https:",
    });
  }
}

export function returnToWorkspace(response: Response, state: unknown, uri: string | undefined, origins: readonly string[]) {
  if (!uri || typeof state !== "string" || !validState.test(state)) return false;
  const key = "oauth_return_" + state;
  const raw = response.req?.headers.cookie?.split(";").map(part => part.trim()).find(part => part.startsWith(key + "="));
  if (!raw) return false;
  let cookie: string;
  try { cookie = decodeURIComponent(raw.slice(key.length + 1)); } catch { return false; }
  const callback = new URL(uri);
  const destination = allowedReturn(cookie, origins, callback);
  if (!destination) return false;
  response.clearCookie(key, { path: callback.pathname });
  response.redirect(303, destination.href);
  return true;
}

import { AppConfigService } from "../config/app-config.service";
import { returnToWorkspace } from "../common/oauth-return";
import { Body, Controller, Delete, Get, Header, Param, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import { oauthPage } from "../common/oauth-page";
import { closeOAuthPopup } from "../common/oauth-popup";
import type { Response } from "express";
import { AuthGuard } from "../auth/auth.guard";
import type { PrincipalRequest } from "../auth/auth.types";
import { RateLimitService } from "../common/rate-limit.service";
import { McpService } from "./mcp.service";

@Controller("api/integrations/mcp")
export class McpController {
  constructor(private readonly mcp: McpService, private readonly limits: RateLimitService, private readonly config: AppConfigService) {}

  @Post("connections")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  create(@Req() request: PrincipalRequest, @Body() body: unknown) {
    this.limits.check(`mcp:create:${request.auth.userId}`, 5, 60_000);
    return this.mcp.create(request.auth.userId, body);
  }

  @Get("connections")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  list(@Req() request: PrincipalRequest) { return this.mcp.list(request.auth.userId); }

  @Get("connections/:id")
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  get(@Req() request: PrincipalRequest, @Param("id") id: string) { return this.mcp.get(request.auth.userId, id); }

  @Delete("connections/:id")
  @UseGuards(AuthGuard)
  remove(@Req() request: PrincipalRequest, @Param("id") id: string) { return this.mcp.remove(request.auth.userId, id); }

  @Get("oauth/callback")
  @Header("Cache-Control", "no-store")
  async callback(
    @Query("state") state: unknown,
    @Query("code") code: unknown,
    @Query("error") error: unknown,
    @Query("iss") issuer: unknown,
    @Res() response: Response,
  ) {
    response.set({ "Referrer-Policy": "no-referrer", "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'", "X-Content-Type-Options": "nosniff" });
    const result = await this.mcp.callback(state, code, error, issuer);
    if (returnToWorkspace(response, state, process.env.MCP_OAUTH_REDIRECT_URI, this.config.corsOrigins)) return;
    response.type("html").send(result.status === "connected"
      ? oauthPage("MCP", `<p>Data source connected. You can close this window and return to the app.</p>${closeOAuthPopup(response)}`)
      : oauthPage("MCP", "<p>Could not connect the data source. Return to the app and start the connection again.</p>"));
  }
}

@Controller("api/meetings/:meetingId/mcp-sources")
export class MeetingMcpSourcesController {
  constructor(private readonly mcp: McpService) {}

  @Get()
  @UseGuards(AuthGuard)
  @Header("Cache-Control", "no-store")
  list(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string) {
    return this.mcp.meetingSources(request.auth.userId, meetingId);
  }

  @Put()
  @UseGuards(AuthGuard)
  replace(@Req() request: PrincipalRequest, @Param("meetingId") meetingId: string, @Body() body: unknown) {
    return this.mcp.replaceMeetingSources(request.auth.userId, meetingId, body);
  }
}

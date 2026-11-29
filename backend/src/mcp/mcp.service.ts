import { BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException, UnauthorizedException } from "@nestjs/common";
import { Client, OAuthError, OAuthErrorCode, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import type { OAuthClientInformationMixed } from "@modelcontextprotocol/client";
import { Prisma, type McpConnection } from "@prisma/client";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { DatabaseService } from "../database/database.service";
import { stringField, uuidField } from "../common/validation";
import { invalidateCalendarBriefing } from "../meetings/calendar-preparation-scope";
import { findSearchCall } from "./gbrain-search";
import { limitMcpResponse, mcpFetch, mcpHttpsUrl } from "./mcp-http";
import { McpTokenCipher } from "./mcp-token-cipher";
import { McpOAuthProvider, type McpOAuthState } from "./mcp-oauth-provider";

const FLOW_TTL_MS = 10 * 60_000;
type OAuthClientInput = { client_id: string; client_secret?: string; token_endpoint_auth_method?: "client_secret_post" | "client_secret_basic" | "none" };

@Injectable()
export class McpService {
  private readonly cipher = new McpTokenCipher();
  constructor(private readonly database: DatabaseService) {}

  async create(userId: string, input: unknown) {
    const body = this.record(input);
    const name = stringField(body.name, "name", 100);
    const serverUrl = mcpHttpsUrl(stringField(body.server_url, "server_url", 2048)).toString();
    const oauthClient = body.oauth_client === undefined ? undefined : this.oauthClient(body.oauth_client);
    const callback = this.callbackUrl();

    const state = randomBytes(32).toString("base64url");
    const flowId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + FLOW_TTL_MS);
    let connection;
    try {
      connection = await this.database.$transaction(async (tx) => {
        const existing = await tx.$queryRaw<{ id: string }[]>`
          SELECT "id" FROM "mcp_connections"
          WHERE "user_id" = ${userId}::uuid AND "server_url" = ${serverUrl} FOR UPDATE
        `;
        const flow = { id: flowId, userId, stateHash: this.hash(state), payloadEncrypted: "", expiresAt, status: "starting" };
        if (!existing.length) {
          return tx.mcpConnection.create({ data: {
            id: randomUUID(), userId, name, serverUrl, flows: { create: flow },
          } });
        }
        const id = existing[0].id;
        const row = await tx.mcpConnection.findUniqueOrThrow({ where: { id } });
        if (row.status === "connected") throw new ConflictException("This MCP endpoint is already connected");
        const inProgress = await tx.mcpOAuthFlow.findFirst({ where: {
          connectionId: id, expiresAt: { gt: now }, status: { in: ["starting", "pending", "processing"] },
        } });
        if (inProgress) throw new ConflictException("OAuth for this MCP endpoint has already started");
        await tx.mcpOAuthFlow.deleteMany({ where: { connectionId: id } });
        await tx.mcpOAuthFlow.create({ data: { ...flow, connectionId: id } });
        return tx.mcpConnection.update({ where: { id }, data: { name, status: "pending" } });
      });
    } catch (error) {
      if ((error as { code?: string }).code === "P2002") throw new ConflictException("OAuth for this MCP endpoint has already started");
      throw error;
    }
    try {
      const oauthState: McpOAuthState = {};
      const seeded = oauthClient ? this.toClientInfo(oauthClient)
        : connection.oauthClientEncrypted ? JSON.parse(this.cipher.decrypt(connection.oauthClientEncrypted)) as OAuthClientInformationMixed : undefined;
      const provider = new McpOAuthProvider(callback, oauthState, state, seeded);
      const transport = new StreamableHTTPClientTransport(new URL(serverUrl), { authProvider: provider, redirectPolicy: "same-origin", onInsufficientScope: "throw", fetch: mcpFetch });
      const client = new Client({ name: "meeting-assistant", version: "1.0.0" });
      try { await client.connect(transport); }
      catch (error) { if (!(error instanceof UnauthorizedError)) throw error; }
      finally { await transport.close().catch(() => undefined); }
      if (!oauthState.authorizationUrl) throw new BadRequestException("MCP server did not start OAuth authorization. Check Protected Resource Metadata and OAuth discovery.");
      mcpHttpsUrl(oauthState.authorizationUrl, true);
      oauthState.clientInformation ??= seeded;
      const payload = { ...oauthState, state, serverUrl, oauthClient };
      await this.database.mcpOAuthFlow.update({ where: { id: flowId }, data: {
        status: "pending", payloadEncrypted: this.cipher.encrypt(JSON.stringify(payload)),
      } });
      return { connection_id: connection.id, status: "pending", authorization_url: oauthState.authorizationUrl, expires_at: expiresAt.toISOString() };
    } catch (error) {
      await this.failFlow(connection.id, flowId, "starting");
      if (error instanceof BadRequestException || error instanceof ServiceUnavailableException) throw error;
      throw new BadRequestException("Failed to start MCP OAuth. Check the server URL and OAuth discovery.");
    }
  }

  async callback(state: unknown, code: unknown, error: unknown, issuer?: unknown) {
    if (typeof state !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new BadRequestException("Invalid OAuth state");
    if (issuer !== undefined && (typeof issuer !== "string" || !issuer.trim() || issuer.length > 2048)) {
      throw new BadRequestException("Invalid OAuth iss");
    }
    const stateHash = this.hash(state);
    const claim = await this.database.mcpOAuthFlow.updateMany({ where: { stateHash, status: "pending", expiresAt: { gt: new Date() } }, data: { status: "processing" } });
    if (!claim.count) throw new BadRequestException("OAuth flow expired or already used");
    const flow = await this.database.mcpOAuthFlow.findUnique({ where: { stateHash }, include: { connection: true } });
    if (!flow) throw new BadRequestException("OAuth flow not found");
    try {
      if (error !== undefined) throw new Error("access_denied");
      if (typeof code !== "string" || !code || code.length > 4096) throw new Error("missing_code");
      const payload = JSON.parse(this.cipher.decrypt(flow.payloadEncrypted)) as McpOAuthState & { state: string; serverUrl: string; oauthClient?: OAuthClientInput };
      if (payload.state !== state) throw new Error("OAuth state mismatch");
      const provider = new McpOAuthProvider(this.callbackUrl(), payload, state, payload.oauthClient ? this.toClientInfo(payload.oauthClient) : undefined);
      const transport = new StreamableHTTPClientTransport(new URL(payload.serverUrl), { authProvider: provider, redirectPolicy: "same-origin", onInsufficientScope: "throw", fetch: mcpFetch });
      try {
        const callbackParams = new URLSearchParams({ code, state });
        if (issuer !== undefined) callbackParams.set("iss", issuer);
        await transport.finishAuth(callbackParams);
        if (!provider.tokens()) throw new Error("OAuth token response missing");
        const client = new Client({ name: "meeting-assistant", version: "1.0.0" });
        await client.connect(transport);
        const tools = await client.listTools();
        const serverName = client.getServerVersion()?.name.slice(0, 240);
        await client.close();
        const tokens = provider.tokens()!;
        const clientInformation = provider.clientInformation();
        await this.database.$transaction(async tx => {
          await tx.mcpConnection.update({ where: { id: flow.connectionId }, data: {
            status: "connected", serverName,
            issuer: typeof tokens.issuer === "string" ? tokens.issuer : null,
            scope: typeof tokens.scope === "string" ? tokens.scope : null,
            oauthClientEncrypted: clientInformation ? this.cipher.encrypt(JSON.stringify(clientInformation)) : null,
            oauthTokensEncrypted: this.cipher.encrypt(JSON.stringify(tokens)), connectedAt: new Date(),
          } });
          await tx.mcpOAuthFlow.update({ where: { id: flow.id }, data: { status: "completed", payloadEncrypted: "" } });
          await this.invalidateSelectedMeetings(tx, flow.userId, flow.connectionId);
        });
        return { status: "connected", tools_count: tools.tools.length };
      } finally { await transport.close().catch(() => undefined); }
    } catch {
      await this.failFlow(flow.connectionId, flow.id, "processing");
      return { status: "error" };
    }
  }

  private async failFlow(connectionId: string, flowId: string, status: "starting" | "processing") {
    await this.database.$transaction([
      this.database.mcpConnection.updateMany({
        where: { id: connectionId, status: "pending", flows: { some: { id: flowId, status } } },
        data: { status: "error" },
      }),
      this.database.mcpOAuthFlow.updateMany({
        where: { id: flowId, status },
        data: { status: "error", payloadEncrypted: "" },
      }),
    ]);
  }

  async list(userId: string) {
    const rows = await this.database.mcpConnection.findMany({
      where: { userId }, orderBy: { createdAt: "desc" }, include: this.activeFlow(),
    });
    let configured = true;
    try { this.callbackUrl(); } catch { configured = false; }
    return { configured, connections: rows.map((row) => this.connectionView(row)) };
  }

  async get(userId: string, id: unknown) {
    const connectionId = uuidField(id, "connection_id");
    const row = await this.database.mcpConnection.findFirst({ where: { id: connectionId, userId }, include: this.activeFlow() });
    if (!row) throw new NotFoundException("MCP connection not found");
    return this.connectionView(row);
  }

  private activeFlow() {
    return { flows: {
      where: { expiresAt: { gt: new Date() }, status: { in: ["starting", "pending", "processing"] } },
      select: { id: true },
      take: 1,
    } };
  }

  private connectionView(row: McpConnection & { flows: { id: string }[] }) {
    const status = row.status === "pending" && !row.flows.length ? "error" : row.status;
    return {
      id: row.id, name: row.name, server_url: row.serverUrl, server_name: row.serverName,
      status, scope: row.scope, connected_at: row.connectedAt, created_at: row.createdAt,
    };
  }

  async replaceMeetingSources(userId: string, meetingIdValue: unknown, input: unknown) {
    const meetingId = uuidField(meetingIdValue, "meeting_id");
    const body = this.record(input);
    if (Object.keys(body).some((key) => key !== "connection_ids")) throw new BadRequestException("Only the connection_ids field is allowed");
    if (!Array.isArray(body.connection_ids) || body.connection_ids.length > 10) throw new BadRequestException("connection_ids must be an array of up to 10 connections");
    const ids = body.connection_ids.map((id) => uuidField(id, "connection_id").toLowerCase());
    if (new Set(ids).size !== ids.length) throw new BadRequestException("connection_ids must not contain duplicates");

    return this.database.$transaction(async (tx) => {
      // Take connection locks before meeting locks, in the same order as disconnect.
      const connections = await tx.$queryRaw<Pick<McpConnection, "id" | "name" | "status" | "serverName" | "serverUrl">[]>`
        SELECT id,name,status,server_name AS "serverName",server_url AS "serverUrl"
        FROM mcp_connections WHERE user_id = ${userId}::uuid AND id = ANY(${ids}::uuid[]) AND status = 'connected'
        ORDER BY id FOR SHARE
      `;
      const [meeting] = await tx.$queryRaw<{ status: string }[]>`
        SELECT status FROM meetings WHERE id = ${meetingId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
      `;
      if (!meeting) throw new NotFoundException("Meeting not found");
      if (connections.length !== ids.length) throw new BadRequestException("All sources must belong to the user and have status connected");
      const previous = await tx.meetingMcpSource.findMany({ where: { meetingId }, select: { connectionId: true } });
      if (previous.length !== ids.length || previous.some(source => !ids.includes(source.connectionId))) {
        await tx.meetingMcpSource.deleteMany({ where: { meetingId } });
        if (ids.length) await tx.meetingMcpSource.createMany({ data: ids.map((connectionId) => ({ meetingId, connectionId })) });
        if (meeting.status === "draft") await invalidateCalendarBriefing(tx, meetingId);
      }
      return { meeting_id: meetingId, sources: connections.map((connection) => ({ id: connection.id, name: connection.name, server_name: connection.serverName, server_url: connection.serverUrl, status: connection.status })) };
    });
  }

  async meetingSources(userId: string, meetingIdValue: unknown) {
    const meetingId = uuidField(meetingIdValue, "meeting_id");
    const meeting = await this.database.meeting.findFirst({ where: { id: meetingId, userId }, select: { id: true } });
    if (!meeting) throw new NotFoundException("Meeting not found");
    const rows = await this.database.meetingMcpSource.findMany({
      where: { meetingId }, orderBy: { createdAt: "asc" },
      select: { connection: { select: { id: true, name: true, serverName: true, serverUrl: true, status: true } } },
    });
    return { meeting_id: meetingId, sources: rows.map(({ connection }) => ({ id: connection.id, name: connection.name, server_name: connection.serverName, server_url: connection.serverUrl, status: connection.status })) };
  }

  async remove(userId: string, id: unknown) {
    const connectionId = uuidField(id, "connection_id");
    await this.database.$transaction(async tx => {
      const [connection] = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM mcp_connections WHERE id = ${connectionId}::uuid AND user_id = ${userId}::uuid FOR UPDATE
      `;
      if (!connection) throw new NotFoundException("MCP connection not found");
      await this.invalidateSelectedMeetings(tx, userId, connectionId);
      await tx.mcpConnection.delete({ where: { id: connectionId } });
    });
    return { disconnected: true };
  }

  private async invalidateSelectedMeetings(tx: Prisma.TransactionClient, userId: string, connectionId: string, status?: "ready") {
    const meetings = await tx.$queryRaw<{ id: string }[]>`
      SELECT m.id FROM meetings m JOIN meeting_mcp_sources s ON s.meeting_id = m.id
      WHERE m.user_id = ${userId}::uuid AND s.connection_id = ${connectionId}::uuid AND m.status = 'draft'
      ORDER BY m.id FOR UPDATE OF m
    `;
    if (meetings.length) await tx.meetingBriefing.deleteMany({ where: {
      meetingId: { in: meetings.map(meeting => meeting.id) }, status, calendarScope: { not: Prisma.DbNull },
    } });
  }

  async callReadTool(userId: string, connectionIdValue: unknown, toolNameValue: unknown, argsValue: unknown, deadline?: AbortSignal) {
    const connectionId = uuidField(connectionIdValue, "connection_id");
    const toolName = stringField(toolNameValue, "tool_name", 100);
    const allowedTools = new Set(["query", "search", "find_pages", "get_page"]);
    if (!allowedTools.has(toolName)) throw new BadRequestException("Only read-only GBrain tools are allowed");
    const args = argsValue === undefined ? {} : this.record(argsValue);
    return this.withReadClient(userId, connectionId, async (client, signal) => {
      const tools = await client.listTools(undefined, { signal });
      if (!tools.tools.some((tool) => tool.name === toolName)) {
        throw new BadRequestException(`MCP server does not provide tool ${toolName}`);
      }
      return client.callTool({ name: toolName, arguments: args }, { signal });
    }, deadline);
  }

  async searchLibraryPages(userId: string, connectionId: string, query: string, deadline: AbortSignal) {
    return this.withReadClient(userId, connectionId, async (client, signal) => {
      const { tools } = await client.listTools(undefined, { signal });
      const hosted = tools.some(tool => tool.name === "fetch" && tool.inputSchema?.properties?.id)
        && tools.some(tool => tool.name === "search" && tool.inputSchema?.properties?.query);
      const call = hosted ? { name: "search", arguments: { query } } : findSearchCall(tools, query);
      if (!call) return null;
      return { hosted, result: await client.callTool(call, { signal }) };
    }, deadline);
  }

  async fetchLibraryPage(userId: string, connectionId: string, id: string, deadline?: AbortSignal) {
    return this.withReadClient(userId, connectionId, async (client, signal) => {
      const { tools } = await client.listTools(undefined, { signal });
      if (!tools.some(tool => tool.name === "fetch" && tool.inputSchema?.properties?.id)) {
        throw new BadRequestException("Connection does not support fetching a page by ID");
      }
      return client.callTool({ name: "fetch", arguments: { id } }, { signal });
    }, deadline);
  }

  async searchMeetingSource(userId: string, connectionId: string, query: string, deadline: AbortSignal) {
    const searchText = stringField(query, "query", 803);
    return this.withReadClient(userId, connectionId, async (client, signal) => {
      const tools = await client.listTools(undefined, { signal });
      const call = findSearchCall(tools.tools, searchText);
      if (!call) return null;
      return { tool: call.name, result: await client.callTool(call, { signal }) };
    }, deadline);
  }

  private async withReadClient<T>(userId: string, connectionId: string, run: (client: Client, signal: AbortSignal) => Promise<T>, deadline?: AbortSignal) {
    deadline?.throwIfAborted();
    // A rotating refresh token can be spent only once, even across backend processes.
    const outcome = await this.database.$transaction(async (tx) => {
      if (deadline) await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      else await tx.$executeRaw`SET LOCAL lock_timeout = '17s'`;
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT "id" FROM "mcp_connections"
        WHERE "id" = ${connectionId}::uuid AND "user_id" = ${userId}::uuid FOR UPDATE
      `;
      const row = locked.length ? await tx.mcpConnection.findUnique({ where: { id: connectionId } }) : null;
      if (!row || row.status !== "connected" || !row.oauthTokensEncrypted) {
        throw new NotFoundException("No active MCP connection found");
      }
      deadline?.throwIfAborted();
      const data: McpOAuthState = {
        tokens: JSON.parse(this.cipher.decrypt(row.oauthTokensEncrypted)),
        clientInformation: row.oauthClientEncrypted ? JSON.parse(this.cipher.decrypt(row.oauthClientEncrypted)) : undefined,
      };
      const persist = async () => {
        if (!data.tokens) return;
        await tx.mcpConnection.update({ where: { id: connectionId }, data: {
          oauthTokensEncrypted: this.cipher.encrypt(JSON.stringify(data.tokens)),
          ...(data.clientInformation ? { oauthClientEncrypted: this.cipher.encrypt(JSON.stringify(data.clientInformation)) } : {}),
          scope: data.tokens.scope ?? row.scope,
        } });
      };
      const provider = new McpOAuthProvider(this.callbackUrl(), data, randomBytes(32).toString("base64url"), undefined, persist);
      const timeout = AbortSignal.timeout(deadline ? 6_000 : 15_000);
      const signal = deadline ? AbortSignal.any([deadline, timeout]) : timeout;
      const responseBudget = { remaining: 512 * 1024 };
      let upstreamUnavailable = false;
      const transport = new StreamableHTTPClientTransport(new URL(row.serverUrl), {
        authProvider: provider,
        redirectPolicy: "same-origin",
        onInsufficientScope: "throw",
        fetch: async (input, init) => {
          try {
            const response = await mcpFetch(input, {
              ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal,
            });
            if (response.status === 429 || response.status >= 500) upstreamUnavailable = true;
            return limitMcpResponse(response, responseBudget);
          } catch (error) {
            upstreamUnavailable = true;
            throw error;
          }
        },
      });
      const client = new Client({ name: "meeting-assistant", version: "1.0.0" });
      try {
        await client.connect(transport, { signal });
        return { result: await run(client, signal) };
      } catch (error) {
        if (signal.aborted) return { error: signal.reason };
        if (!upstreamUnavailable && this.isAuthorizationFailure(error)) {
          await tx.mcpConnection.update({ where: { id: connectionId }, data: {
            status: "reauthorization_required", oauthTokensEncrypted: null,
          } });
          await this.invalidateSelectedMeetings(tx, userId, connectionId, "ready");
          return { error: new UnauthorizedException("MCP requires re-authorization") };
        }
        // Commit refreshed credentials even if the subsequent tool call fails.
        return { error };
      } finally {
        await client.close().catch(() => undefined);
        await transport.close().catch(() => undefined);
      }
    }, { timeout: deadline ? 10_000 : 35_000, ...(deadline && { maxWait: 1_000 }) });
    if ("error" in outcome) throw outcome.error;
    return outcome.result;
  }

  private isAuthorizationFailure(error: unknown) {
    return error instanceof UnauthorizedError
      || (error instanceof SdkHttpError && error.code === SdkErrorCode.ClientHttpAuthentication)
      || (error instanceof OAuthError && (
        error.code === OAuthErrorCode.InvalidGrant
        || error.code === OAuthErrorCode.InvalidClient
        || error.code === OAuthErrorCode.UnauthorizedClient
      ));
  }

  private callbackUrl() {
    const callback = process.env.MCP_OAUTH_REDIRECT_URI?.trim();
    if (!callback) throw new ServiceUnavailableException("Set MCP_OAUTH_REDIRECT_URI");
    try {
      const callbackUrl = new URL(callback);
      const isLocalDev = callbackUrl.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(callbackUrl.hostname);
      if (callbackUrl.protocol !== "https:" && !isLocalDev) throw new Error();
    }
    catch { throw new ServiceUnavailableException("MCP_OAUTH_REDIRECT_URI must be an HTTPS URL"); }
    this.cipher.assertConfigured();
    return callback;
  }
  private hash(value: string) { return createHash("sha256").update(value).digest("hex"); }
  private record(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new BadRequestException("Expected a JSON object");
    return value as Record<string, unknown>;
  }
  private oauthClient(value: unknown): OAuthClientInput {
    const body = this.record(value);
    const clientId = stringField(body.client_id, "oauth_client.client_id", 500);
    const clientSecret = body.client_secret === undefined ? undefined : stringField(body.client_secret, "oauth_client.client_secret", 2000);
    const method = body.token_endpoint_auth_method ?? (clientSecret ? "client_secret_post" : "none");
    if (method !== "client_secret_post" && method !== "client_secret_basic" && method !== "none") {
      throw new BadRequestException("Invalid token_endpoint_auth_method");
    }
    if (method !== "none" && !clientSecret) throw new BadRequestException("The selected OAuth method requires client_secret");
    return { client_id: clientId, ...(clientSecret ? { client_secret: clientSecret } : {}), token_endpoint_auth_method: method };
  }
  private toClientInfo(value: OAuthClientInput): OAuthClientInformationMixed {
    return { client_id: value.client_id, ...(value.client_secret ? { client_secret: value.client_secret } : {}), token_endpoint_auth_method: value.token_endpoint_auth_method || "client_secret_post" } as OAuthClientInformationMixed;
  }
}

import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { McpService } from "../src/mcp/mcp.service";
import { McpTokenCipher } from "../src/mcp/mcp-token-cipher";
import { MeetingMcpContextService } from "../src/mcp/meeting-mcp-context.service";

test("MCP refresh is serialized and expired authorization can restart on the same connection", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID();
  const id = randomUUID();
  const origin = "https://1.1.1.1";
  const serverUrl = origin + "/mcp";
  const cipher = new McpTokenCipher();
  const redirectUri = "https://app.example.test/api/integrations/mcp/oauth/callback";
  for (const [key, value] of Object.entries({
    MCP_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
    MCP_OAUTH_REDIRECT_URI: redirectUri,
  })) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
  }
  t.after(async () => {
    try { await db.appUser.deleteMany({ where: { id: userId } }); }
    finally { await db.$disconnect(); }
  });
  await db.appUser.create({ data: { id: userId, name: "MCP test" } });
  await db.mcpConnection.create({ data: {
    id, userId, serverUrl, name: "Brain", status: "connected", issuer: origin,
    oauthClientEncrypted: cipher.encrypt(JSON.stringify({ client_id: "client", issuer: origin })),
    oauthTokensEncrypted: cipher.encrypt(JSON.stringify({
      access_token: "expired", token_type: "Bearer", refresh_token: "refresh", issuer: origin,
    })),
  } });
  const meetingId = randomUUID();
  await db.meeting.create({ data: {
    id: meetingId, userId, title: "Contract", type: "negotiation", goals: [{ text: "Agree deadlines" }],
    mcpSources: { create: { connectionId: id } },
  } });

  let refreshes = 0;
  let revoked = false;
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.includes("oauth-protected-resource")) {
      return Response.json({ resource: serverUrl, authorization_servers: [origin] });
    }
    if (url.pathname.includes("oauth-authorization-server")) {
      return Response.json({
        issuer: origin, authorization_endpoint: origin + "/authorize", token_endpoint: origin + "/token",
        response_types_supported: ["code"], code_challenge_methods_supported: ["S256"],
      });
    }
    if (url.pathname === "/token") {
      refreshes++;
      assert.match(String(init?.body), /refresh_token=refresh/);
      await new Promise((resolve) => setTimeout(resolve, 30));
      return Response.json({ access_token: "new-access", token_type: "Bearer" });
    }
    if (revoked || new Headers(init?.headers).get("authorization") !== "Bearer new-access") {
      return new Response(null, { status: 401, headers: {
        "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
      } });
    }
    const request = JSON.parse(String(init?.body));
    if (!("id" in request)) return new Response(null, { status: 202 });
    const result = request.method === "initialize"
      ? { protocolVersion: request.params.protocolVersion, serverInfo: { name: "Brain", version: "1" }, capabilities: { tools: {} } }
      : request.method === "tools/list"
        ? { tools: [{ name: "search", inputSchema: { type: "object", properties: { query: { type: "string" } } } }] }
        : { content: [{ type: "text", text: JSON.stringify([{ slug: "terms", chunk_text: "Agreement excerpt" }]) }] };
    return Response.json({ jsonrpc: "2.0", id: request.id, result });
  });

  const service = new McpService(db);
  const context = new MeetingMcpContextService(db, service);
  const results = await Promise.all([
    service.callReadTool(userId, id, "search", { query: "meeting" }),
    context.collect(userId, meetingId),
  ]);
  assert.equal(results[1][0].fragments[0].locator, "terms");
  assert.equal(refreshes, 1);
  const row = await db.mcpConnection.findUniqueOrThrow({ where: { id } });
  assert.equal(JSON.parse(cipher.decrypt(row.oauthTokensEncrypted!)).refresh_token, "refresh");

  revoked = true;
  await assert.rejects(service.callReadTool(userId, id, "search", { query: "meeting" }));
  assert.equal((await service.get(userId, id)).status, "reauthorization_required");
  const body = { name: "Brain", server_url: serverUrl, oauth_client: { client_id: "client" } };
  const first = await service.create(userId, body);
  assert.equal(first.connection_id, id);
  await assert.rejects(service.create(userId, body), /already started/);
  await db.mcpOAuthFlow.updateMany({ where: { connectionId: id }, data: { expiresAt: new Date(0) } });
  assert.equal((await service.get(userId, id)).status, "error");
  const restarted = await service.create(userId, body);
  assert.equal(restarted.connection_id, id);
  const state = new URL(restarted.authorization_url).searchParams.get("state");
  assert.deepEqual(await service.callback(state, undefined, "access_denied"), { status: "error" });
  assert.equal((await service.create(userId, body)).connection_id, id);
  await service.remove(userId, id);
  assert.notEqual((await service.create(userId, body)).connection_id, id);
});

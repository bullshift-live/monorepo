import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { DatabaseService } from "../src/database/database.service";
import { McpService } from "../src/mcp/mcp.service";
import { McpTokenCipher } from "../src/mcp/mcp-token-cipher";

const state = "s".repeat(43);
const serverUrl = "https://1.1.1.1/mcp";
const issuer = "https://auth.example.test";

test("MCP OAuth rejects invalid issuers before exchanging code and consumes state only once", async (t) => {
  const settings = {
    MCP_TOKEN_ENCRYPTION_KEY: Buffer.alloc(32, 5).toString("base64"),
    MCP_OAUTH_REDIRECT_URI: "https://app.example.test/api/integrations/mcp/oauth/callback",
  };
  for (const [key, value] of Object.entries(settings)) {
    const original = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (original === undefined) delete process.env[key];
      else process.env[key] = original;
    });
  }

  const payloadEncrypted = new McpTokenCipher().encrypt(JSON.stringify({
    state, serverUrl, codeVerifier: "v".repeat(43),
    clientInformation: { client_id: "test-client", issuer },
    discoveryState: {
      authorizationServerUrl: issuer,
      resourceMetadata: { resource: serverUrl, authorization_servers: [issuer] },
      authorizationServerMetadata: {
        issuer,
        authorization_endpoint: issuer + "/authorize",
        token_endpoint: "https://1.1.1.1/token",
        authorization_response_iss_parameter_supported: true,
      },
    },
  }));
  const network = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected network request");
  });

  for (const callbackIssuer of ["https://other.example.test", undefined, issuer]) {
    let pending = true;
    const db = {
      $transaction: async (operations: Promise<unknown>[]) => Promise.all(operations),
      mcpOAuthFlow: {
        updateMany: async (query: { data: { status: string } }) => {
          if (query.data.status === "error") return { count: 1 };
          const count = pending ? 1 : 0;
          pending = false;
          return { count };
        },
        findUnique: async () => ({ id: "flow", connectionId: "connection", payloadEncrypted }),
      },
      mcpConnection: { updateMany: async () => ({ count: 1 }) },
    };
    const service = new McpService(db as unknown as DatabaseService);
    await assert.rejects(service.callback(state, "code", undefined, [issuer, issuer]), /Invalid OAuth iss/);
    assert.deepEqual(await service.callback(state, "code", undefined, callbackIssuer), { status: "error" });
    assert.equal(network.mock.callCount(), callbackIssuer === issuer ? 1 : 0);
    await assert.rejects(service.callback(state, "code", undefined, issuer), /already used/);
  }
});

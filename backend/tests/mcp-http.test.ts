import assert from "node:assert/strict";
import { test } from "node:test";
import { mcpFetch } from "../src/mcp/mcp-http";

test("MCP rejects non-public and unsafe URLs before dispatch", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async () => new Response());
  for (const url of [
    "https://localhost./mcp", "https://127.1/mcp", "https://169.254.169.254/",
    "https://[::ffff:168.63.129.16]/", "https://[::ffff:169.254.169.254]/",
    "https://100.64.0.1/", "https://[::ffff:10.0.0.1]/", "https://[fe90::1]/",
    "https://[64:ff9b::a00:1]/", "https://192.0.2.1/", "http://1.1.1.1/",
    "https://user:pass@1.1.1.1/", "https://1.1.1.1:8443/",
  ]) await assert.rejects(mcpFetch(url), /HTTPS URL|non-public address/);
  assert.equal(network.mock.callCount(), 0);
});

test("MCP dispatches with checked lookup and overrides redirect following", async (t) => {
  const network = t.mock.method(globalThis, "fetch", async (_input: unknown, init: RequestInit) => {
    assert.equal(init.redirect, "error");
    assert.ok("dispatcher" in init);
    return new Response();
  });
  await mcpFetch("https://1.1.1.1/oauth/metadata?audience=mcp", { redirect: "follow" });
  await mcpFetch("https://[::ffff:1.1.1.1]/mcp");
  assert.equal(network.mock.callCount(), 2);
});

test("MCP response budget is shared by streamed response bodies", async () => {
  const { limitMcpResponse } = await import("../src/mcp/mcp-http");
  const budget = { remaining: 6 };
  assert.equal(await limitMcpResponse(new Response("abc"), budget).text(), "abc");
  await assert.rejects(limitMcpResponse(new Response("abcd"), budget).text(), /MCP response budget exceeded/);
});

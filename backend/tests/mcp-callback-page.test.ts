import type { AppConfigService } from "../src/config/app-config.service";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import type { Response } from "express";
import type { RateLimitService } from "../src/common/rate-limit.service";
import { McpController } from "../src/mcp/mcp.controller";
import type { McpService } from "../src/mcp/mcp.service";

test("the callback permits its close script only after a successful connection", async () => {
  for (const status of ["connected", "error"]) {
    const service = { callback: async () => ({ status }) } as McpService;
    const controller = new McpController(service, {} as RateLimitService, { corsOrigins: [] } as unknown as AppConfigService);
    const headers: Record<string, string> = {};
    let html = "";
    const response = {
      set(key: string | Record<string, string>, value: string) {
        Object.assign(headers, typeof key === "string" ? { [key]: value } : key);
      },
      type() { return this; },
      send(body: string) { html = body; },
    };
    await controller.callback("state", "code", undefined, undefined, response as unknown as Response);
    const script = html.match(/<script>([^<]+)<\/script>/)?.[1];
    if (status === "connected") {
      assert.equal(script, "window.close();");
      const hash = createHash("sha256").update(script).digest("base64");
      assert.ok(headers["Content-Security-Policy"].includes(`script-src 'sha256-${hash}'`));
    } else {
      assert.equal(script, undefined);
      assert.match(html, /Could not connect/);
    }
  }
});

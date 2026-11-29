import assert from "node:assert/strict";
import { test } from "node:test";
import { AppConfigService } from "../src/config/app-config.service";

test("LAN development origins grant API access only on the development backend", () => {
  const previous = { ...process.env };
  const lan = "http://192.168.0.236:5200";
  try {
    process.env.CORS_ORIGINS = "https://bullshift.live";
    process.env.EVEN_HUB_DEV_ORIGINS = [lan, "*", "null", lan + "/path"].join(",");
    process.env.NODE_ENV = "development";
    const dev = new AppConfigService();
    assert.deepEqual(dev.apiCorsOrigins, ["https://bullshift.live", lan]);
    assert.deepEqual(dev.corsOrigins, ["https://bullshift.live"]);

    process.env.NODE_ENV = "production";
    assert.deepEqual(new AppConfigService().apiCorsOrigins, ["https://bullshift.live"]);
  } finally {
    for (const key of ["NODE_ENV", "CORS_ORIGINS", "EVEN_HUB_DEV_ORIGINS"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

test("temporary production API access preserves cookie-based OAuth origin restrictions", () => {
  const previous = process.env.CORS_ALLOW_ALL_ORIGINS;
  try {
    process.env.CORS_ALLOW_ALL_ORIGINS = "false";
    const closed = new AppConfigService();
    assert.deepEqual(closed.httpCorsOrigin("/api/me"), closed.apiCorsOrigins);
    process.env.CORS_ALLOW_ALL_ORIGINS = "true";
    const open = new AppConfigService();
    for (const path of ["/api/meetings", "/api/me", "/api/auth/browser-handoff/claim"]) {
      assert.equal(open.httpCorsOrigin(path), true);
    }
    for (const path of ["/api/auth/google/start", "/api/auth/google/result", "/api/auth/oauth/return",
      "/api/integrations/google-calendar/connect-write", "/api/integrations/mcp/OAuth/Callback/"]) {
      assert.deepEqual(open.httpCorsOrigin(path), open.apiCorsOrigins);
    }
    assert.deepEqual(open.corsOrigins, closed.corsOrigins);
  } finally {
    if (previous === undefined) delete process.env.CORS_ALLOW_ALL_ORIGINS;
    else process.env.CORS_ALLOW_ALL_ORIGINS = previous;
  }
});

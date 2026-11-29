import assert from "node:assert/strict";
import { test } from "node:test";
import { AppConfigService } from "../src/config/app-config.service";
import { apiCorsOptions } from "../src/common/api-cors";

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

test("the production allowlist only accepts exact web origins, even with the legacy flag set", () => {
  const previous = { ...process.env };
  try {
    process.env.NODE_ENV = "production";
    process.env.CORS_ALLOW_ALL_ORIGINS = "true";
    process.env.CORS_ORIGINS = "https://bullshift.live,*,null,https://bullshift.live/path";
    assert.deepEqual(new AppConfigService().apiCorsOrigins, ["https://bullshift.live"]);
  } finally {
    for (const key of ["NODE_ENV", "CORS_ALLOW_ALL_ORIGINS", "CORS_ORIGINS"]) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});

function preflight(path: string, origin: string, method = "GET", headers = "Authorization") {
  return apiCorsOptions({ path, method: "OPTIONS", headers: {
    origin, "access-control-request-method": method, "access-control-request-headers": headers,
  } }, ["https://bullshift.live"]);
}

test("the website keeps credentials for OAuth and protected routes", () => {
  for (const path of ["/api/auth/google/start", "/api/me"]) {
    const cors = preflight(path, "https://bullshift.live", "POST");
    assert.equal(cors.origin, "https://bullshift.live");
    assert.equal(cors.credentials, true);
    assert.ok(cors.allowedHeaders.includes("X-Telegram-Session"));
  }
});

test("the changing Even Hub loopback port can claim a code and use Bearer routes", () => {
  for (const origin of ["http://127.0.0.1:50496", "http://127.0.0.1:41811"]) {
    const claim = preflight("/api/auth/browser-handoff/claim", origin, "POST", "content-type");
    assert.deepEqual([claim.origin, claim.credentials], [origin, false]);
    for (const path of ["/api/me", "/api/meetings/example/live-sessions", "/api/glasses/gmail-notifications/stream",
      "/api/workspace/events", "/api/integrations/google/gmail/companion-result"]) {
      const bearer = preflight(path, origin, "GET", "content-type, authorization");
      assert.deepEqual([bearer.origin, bearer.credentials], [origin, false]);
    }
    const actual = apiCorsOptions({ path: "/api/me", method: "GET", headers: { origin, authorization: "Bearer fixture" } }, []);
    assert.deepEqual([actual.origin, actual.credentials], [origin, false]);
    assert.equal(apiCorsOptions({ path: "/api/me", method: "GET", headers: { origin } }, []).origin, false);
  }
});

test("loopback cannot use the cookie routes and foreign origins cannot use the API", () => {
  const origin = "http://127.0.0.1:50496";
  for (const path of ["/api/auth/google/start", "/api/auth/google/result", "/api/auth/oauth/return",
    "/api/integrations/google-calendar/connect", "/api/integrations/google-calendar/connect-write",
    "/api/integrations/mcp/oauth/callback", "/api/integrations/notion/callback", "/api/telegram/business/webhook",
    "/api/meetings-extra", "/api/voice"]) {
    assert.equal(preflight(path, origin, "POST").origin, false);
  }
  assert.equal(preflight("/api/me", origin, "GET", "content-type").origin, false);
  assert.equal(preflight("/api/auth/browser-handoff/claim", origin, "GET").origin, false);
  for (const foreign of ["https://example.com", "https://bullshift.live.example.com", "null", "http://localhost:50496",
    "http://127.0.0.1:65536", "http://127.0.0.1:0", "http://127.0.0.1:50496.example.com", "http://127.0.0.1:50496/path"]) {
    assert.equal(preflight("/api/me", foreign).origin, false);
  }
});

require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { createHash, createHmac } = require("node:crypto");

test("HTTP product flow enforces account ownership and glasses read permissions", async () => {
  process.env.APP_DB_PATH = "memory://product-http";
  process.env.TELEGRAM_SESSION_DB_PATH = "memory://product-http-telegram";
  process.env.TELEGRAM_BOT_TOKEN = "123456:TEST-TOKEN-NOT-REAL";
  delete process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
  process.env.GOOGLE_CLIENT_ID = "http-test-client";
  process.env.GOOGLE_CLIENT_SECRET = "http-test-secret";
  process.env.GOOGLE_REDIRECT_URI = "http://localhost/api/auth/google/callback";
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const app = await NestFactory.create(AppModule, { logger: false });
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    async function request(path, method = "GET", body, token, cookie) {
      const response = await fetch(base + path, {
        method,
        headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(cookie ? { Cookie: cookie } : {}) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const json = response.headers.get("content-type")?.includes("application/json");
      return { status: response.status, body: json ? await response.json() : await response.text(), cache: response.headers.get("cache-control"), csp: response.headers.get("content-security-policy"), cookie: response.headers.get("set-cookie")?.split(";")[0] };
    }
    const { GoogleProviderService, CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
    const google = app.get(GoogleProviderService);
    function initData(id, name) {
      const params = new URLSearchParams({ auth_date: String(Math.floor(Date.now() / 1000)), user: JSON.stringify({ id, first_name: name }) });
      const data = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([key, value]) => `${key}=${value}`).join("\n");
      const secret = createHmac("sha256", "WebAppData").update(process.env.TELEGRAM_BOT_TOKEN).digest();
      params.set("hash", createHmac("sha256", secret).update(data).digest("hex"));
      return params.toString();
    }
    const alice = await request("/api/auth/telegram", "POST", { init_data: initData(1111, "Alice") });
    assert.equal(alice.status, 200); assert.equal(alice.cache, "no-store");
    const bob = await request("/api/auth/telegram", "POST", { init_data: initData(2222, "Bob") });
    assert.equal(bob.status, 200);
    assert.equal((await request("/api/auth/telegram", "POST", { init_data: initData(1111, "Alice").replace("Alice", "Mallory") })).status, 401);
    assert.equal((await request("/api/auth/register", "POST", {})).status, 404);
    assert.equal((await request("/api/auth/telegram", "POST", { init_data: initData(1111, "Alice") })).body.user.id, alice.body.user.id);
    const userToken = alice.body.access_token;
    const handoff = await request("/api/auth/browser-handoff", "POST", {}, userToken);
    assert.equal(handoff.status, 201);
    const browser = await request("/api/auth/browser-handoff/claim", "POST", { code: handoff.body.code });
    assert.equal(browser.status, 200);
    assert.equal(browser.body.user.id, alice.body.user.id);
    assert.equal((await request("/api/auth/browser-handoff/claim", "POST", { code: handoff.body.code })).status, 401);
    // Exercise real HTTP OAuth coordination without contacting Google accounts.
    google.exchange = async () => ({ identity: { provider: "google", subject: "http-google", name: "Google User", email: "http@example.com" }, scopes: [] });
    const start = await request("/api/auth/google/start", "POST", {});
    assert.equal(start.status, 201);
    assert.ok(start.cookie);
    assert.equal(start.body.browserSecret, undefined);
    const state = new URL(start.body.authorization_url).searchParams.get("state");
    const callbackUrl = `/api/auth/google/callback?state=${state}&code=fake-http-code`;
    assert.equal((await request(callbackUrl)).status, 401);
    const confirmed = await request(callbackUrl, "GET", undefined, undefined, start.cookie);
    assert.equal(confirmed.status, 200);
    const script = confirmed.body.match(/<script>([^<]+)<\/script>/)?.[1];
    assert.equal(script, "window.close();");
    assert.ok(confirmed.csp.includes(`script-src 'sha256-${createHash("sha256").update(script).digest("base64")}'`));
    const deniedFlow = await request("/api/auth/google/start", "POST", {}, undefined, start.cookie);
    const deniedState = new URL(deniedFlow.body.authorization_url).searchParams.get("state");
    const url = "http://localhost:5173/#/settings";
    const remember = (destination) => request("/api/auth/oauth/return", "POST", { provider: "google", state: deniedState, url: destination });
    assert.equal((await remember("https://outside.example")).status, 400);
    const mobile = await remember(url);
    assert.equal(mobile.status, 204);
    const denied = await request(`/api/auth/google/callback?state=${deniedState}&error=access_denied`, "GET", undefined, undefined, start.cookie);
    assert.equal(denied.status, 200);
    assert.match(denied.body, /Could not complete authorization/);
    assert.doesNotMatch(denied.body, /<script>/);
    assert.doesNotMatch(denied.csp, /script-src/);
    assert.equal((await request("/api/auth/google/result", "POST", { poll_token: start.body.poll_token })).status, 401);
    const googleLogin = await request("/api/auth/google/result", "POST", { poll_token: start.body.poll_token }, undefined, start.cookie);
    assert.equal(googleLogin.body.status, "authorized");
    assert.ok(googleLogin.body.access_token.startsWith("usr_"));
    assert.equal((await request("/api/auth/google/result", "POST", { poll_token: start.body.poll_token }, undefined, start.cookie)).body.status, "delivered");
    assert.equal((await request("/api/integrations/google-calendar/status", "GET", undefined, userToken)).body.connected, false);
    google.exchange = async () => ({ identity: { provider: "google", subject: "http-google-alice", name: "Alice Google", email: "alice@example.com" }, scopes: [CALENDAR_READ_SCOPE], refreshToken: "test-refresh-token" });
    const browserToken = browser.body.access_token;
    const calendarFlow = await request("/api/integrations/google-calendar/connect", "POST", {}, browserToken, start.cookie);
    const mobileStart = await request("/api/auth/google/start", "POST", {});
    const mobileState = new URL(mobileStart.body.authorization_url).searchParams.get("state");
    const marker = await request("/api/auth/oauth/return", "POST", { provider: "google", state: mobileState, url });
    const mobileCallback = await fetch(base + "/api/auth/google/callback?state=" + mobileState + "&code=test", {
      redirect: "manual", headers: { Cookie: mobileStart.cookie + "; " + marker.cookie },
    });
    assert.equal(mobileCallback.status, 303);
    assert.equal(mobileCallback.headers.get("location"), url);
    const calendarState = new URL(calendarFlow.body.authorization_url).searchParams.get("state");
    await request(`/api/auth/google/callback?state=${calendarState}&code=fake-calendar-code`, "GET", undefined, undefined, start.cookie);
    const calendarResult = await request("/api/auth/google/result", "POST", { poll_token: calendarFlow.body.poll_token }, browserToken, start.cookie);
    assert.equal(calendarResult.body.status, "connected");
    assert.equal(calendarResult.body.google_calendar.connected, true);
    assert.equal(JSON.stringify(calendarResult.body).includes("test-refresh-token"), false);
    const linked = await request("/api/me", "GET", undefined, userToken);
    assert.deepEqual(linked.body.identities.map((item) => item.provider), ["google", "telegram"]);
    assert.equal((await request("/api/integrations/google-calendar", "DELETE", undefined, userToken)).body.connected, false);
    assert.equal((await request("/api/integrations/google-calendar/status", "GET", undefined, userToken)).body.connected, false);
    assert.equal((await request("/api/meetings")).status, 401);
    assert.equal((await request("/api/me/preferences", "PATCH", { language: "en", hint_frequency: "on_demand" }, userToken)).status, 200);
    const person = await request("/api/people", "POST", { name: "Контрагент" }, userToken);
    assert.equal(person.status, 201);
    const meeting = await request("/api/meetings", "POST", { title: "Контракт", person_ids: [person.body.id], goals: ["Согласовать сроки"], scheduled_at: "2026-11-25T12:00:00Z" }, userToken);
    assert.equal(meeting.status, 201);
    assert.equal(meeting.body.language, "en");
    assert.equal(meeting.body.hint_frequency, "on_demand");
    assert.equal((await request(`/api/meetings/${meeting.body.id}`, "GET", undefined, bob.body.access_token)).status, 404);
    assert.equal((await request(`/api/meetings/${meeting.body.id}`, "PATCH", { title: "Hijacked" }, bob.body.access_token)).status, 404);

    const challenge = await request("/api/devices/pairing-codes", "POST", { name: "Очки" });
    assert.equal(challenge.status, 201);
    assert.equal((await request("/api/devices/pair", "POST", { code: challenge.body.code }, userToken)).status, 201);
    const delivery = await request("/api/devices/pairing-status", "POST", { poll_token: challenge.body.poll_token });
    assert.equal(delivery.body.status, "paired");
    const deviceToken = delivery.body.device_token;
    const list = await request("/api/meetings?date=2026-11-25", "GET", undefined, deviceToken);
    assert.equal(list.status, 200);
    assert.equal(list.body[0].id, meeting.body.id);
    assert.equal((await request(`/api/meetings/${meeting.body.id}`, "GET", undefined, deviceToken)).status, 200);
    assert.equal((await request(`/api/meetings/${meeting.body.id}`, "PATCH", { title: "Changed" }, deviceToken)).status, 401);
    assert.equal((await request("/api/people", "GET", undefined, deviceToken)).status, 401);
    const revoke = await request(`/api/devices/${delivery.body.device.id}`, "DELETE", undefined, userToken);
    assert.equal(revoke.status, 200);
    assert.equal((await request("/api/meetings", "GET", undefined, deviceToken)).status, 401);
    assert.equal((await request("/api/auth/logout", "POST", {}, userToken)).status, 200);
    assert.equal((await request("/api/me", "GET", undefined, userToken)).status, 401);
  } finally {
    await app.close();
  }
});

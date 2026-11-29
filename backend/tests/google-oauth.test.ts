import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import { HttpException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { AuthService } from "../src/auth/auth.service";
import { GoogleOAuthService } from "../src/google/google-oauth.service";
import { CALENDAR_READ_SCOPE, GoogleProviderService, type GoogleAuthorization } from "../src/google/google-provider.service";
import { GoogleTokenCipher } from "../src/google/google-token-cipher";

class FakeGoogle extends GoogleProviderService {
  calls = 0;
  authorization: GoogleAuthorization = { identity: { provider: "google", subject: randomUUID(), name: "Google User", email: "person@example.com" }, scopes: ["openid", "email", "profile"] };
  override authorizationUrl(state: string, nonce: string, challenge: string, calendar: boolean) {
    return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({ state, nonce, code_challenge: challenge, code_challenge_method: "S256", calendar: String(calendar) })}`;
  }
  override async exchange(code: string, verifier: string, nonce: string) {
    assert.ok(code);
    assert.match(verifier, /^[A-Za-z0-9_-]{64}$/);
    assert.match(nonce, /^[A-Za-z0-9_-]{43}$/);
    this.calls++;
    return this.authorization;
  }
}

async function setup() {
  const database = new DatabaseService();
  await database.onModuleInit();
  const auth = new AuthService(database);
  const provider = new FakeGoogle();
  const oauth = new GoogleOAuthService(database, auth, provider);
  return { database, auth, provider, oauth };
}
const httpStatus = (status: number) => (error: unknown) => error instanceof HttpException && error.getStatus() === status;

test("Google login requires initiating browser, consumes state and result once, expires, never persists app tokens", async () => {
  const { database, auth, provider, oauth } = await setup();
  try {
    const flow = await oauth.start("login");
    const state = new URL(flow.authorization_url).searchParams.get("state")!;
    assert.notEqual(state, flow.poll_token);
    assert.deepEqual(await oauth.result(flow.poll_token, undefined, flow.browserSecret), { status: "pending" });
    await assert.rejects(oauth.result(flow.poll_token), httpStatus(401));
    await assert.rejects(oauth.callback(state, "code", undefined), httpStatus(401));
    await assert.rejects(oauth.callback(state, "code", undefined, "x".repeat(43)), httpStatus(400));
    assert.equal(provider.calls, 0);
    assert.deepEqual(await oauth.callback(state, "code", undefined, flow.browserSecret), { status: "ready" });
    await assert.rejects(oauth.callback(state, "code", undefined, flow.browserSecret), httpStatus(400));
    assert.equal(provider.calls, 1);
    const results = await Promise.all([
      oauth.result(flow.poll_token, undefined, flow.browserSecret),
      oauth.result(flow.poll_token, undefined, flow.browserSecret),
    ]);
    const delivered = results.find((result) => result.status === "authorized");
    assert.ok(delivered && "access_token" in delivered);
    assert.equal(results.filter((result) => result.status === "delivered").length, 1);
    assert.equal((await auth.resolve(`Bearer ${delivered.access_token}`)).kind, "user");
    const stored = (await database.query<{ identity: unknown; credentials: unknown }>("SELECT identity,credentials FROM google_oauth_flows WHERE id=$1::uuid", [flow.flow_id])).rows[0];
    assert.equal(stored.identity, null);
    assert.equal(stored.credentials, null);
    const expired = await oauth.start("login");
    await database.query("UPDATE google_oauth_flows SET expires_at=NOW()-interval '1 second' WHERE id=$1::uuid", [expired.flow_id]);
    await assert.rejects(oauth.callback(new URL(expired.authorization_url).searchParams.get("state"), "code", undefined, expired.browserSecret), httpStatus(400));
    await assert.rejects(oauth.result(expired.poll_token, undefined, expired.browserSecret), httpStatus(404));
  } finally { await database.onModuleDestroy(); }
});

test("Google link and calendar require owner session, verified scope, encrypted refresh token, and cancel cleanly", async () => {
  const previousKey = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 3).toString("base64");
  const { database, auth, provider, oauth } = await setup();
  try {
    const owner = await auth.authenticateIdentity({ provider: "telegram", subject: `${randomUUID()}:owner`, name: "Owner" });
    const other = await auth.authenticateIdentity({ provider: "telegram", subject: `${randomUUID()}:other`, name: "Other" });
    const principal = await auth.resolve(`Bearer ${owner.access_token}`);
    const link = await oauth.start("link", principal);
    await oauth.callback(new URL(link.authorization_url).searchParams.get("state"), "code", undefined, link.browserSecret);
    await assert.rejects(oauth.result(link.poll_token, `Bearer ${other.access_token}`, link.browserSecret), httpStatus(401));
    const linked = await oauth.result(link.poll_token, `Bearer ${owner.access_token}`, link.browserSecret);
    assert.equal(linked.status, "authorized");
    const identities = (await auth.me(owner.user.id)).identities;
    assert.deepEqual(identities.map((identity) => identity.provider), ["google", "telegram"]);

    provider.authorization = { ...provider.authorization, scopes: ["openid", "email", "profile"], refreshToken: "secret-refresh-token" };
    const declined = await oauth.start("calendar", principal);
    assert.deepEqual(await oauth.callback(new URL(declined.authorization_url).searchParams.get("state"), "code", undefined, declined.browserSecret), { status: "error" });
    assert.equal((await oauth.result(declined.poll_token, `Bearer ${owner.access_token}`, declined.browserSecret)).status, "error");
    assert.equal((await oauth.calendarStatus(owner.user.id)).connected, false);

    provider.authorization.scopes.push(CALENDAR_READ_SCOPE);
    const calendar = await oauth.start("calendar", principal);
    await oauth.callback(new URL(calendar.authorization_url).searchParams.get("state"), "code", undefined, calendar.browserSecret);
    const connection = await oauth.result(calendar.poll_token, `Bearer ${owner.access_token}`, calendar.browserSecret);
    assert.equal(connection.status, "connected");
    const stored = (await database.query<{ refresh_token: string }>("SELECT refresh_token FROM google_connections WHERE user_id=$1::uuid", [owner.user.id])).rows[0];
    assert.ok(!stored.refresh_token.includes("secret-refresh-token"));
    assert.equal(new GoogleTokenCipher().decrypt(stored.refresh_token), "secret-refresh-token");
    assert.equal((await oauth.calendarStatus(other.user.id)).connected, false);

    provider.authorization.refreshToken = undefined;
    const renew = await oauth.start("calendar", principal);
    await oauth.callback(new URL(renew.authorization_url).searchParams.get("state"), "code", undefined, renew.browserSecret);
    assert.equal((await oauth.result(renew.poll_token, `Bearer ${owner.access_token}`, renew.browserSecret)).status, "connected");
    assert.equal((await database.query<{ refresh_token: string }>("SELECT refresh_token FROM google_connections WHERE user_id=$1::uuid", [owner.user.id])).rows[0].refresh_token, stored.refresh_token);

    const cancelled = await oauth.start("calendar", principal);
    await oauth.callback(new URL(cancelled.authorization_url).searchParams.get("state"), "code", undefined, cancelled.browserSecret);
    await oauth.disconnectCalendar(owner.user.id);
    await assert.rejects(oauth.result(cancelled.poll_token, `Bearer ${owner.access_token}`, cancelled.browserSecret), httpStatus(404));
    assert.equal((await oauth.calendarStatus(owner.user.id)).connected, false);
    assert.equal((await auth.me(owner.user.id)).identities.length, 2);

    // Cancel a claimed first connection before its transaction, so it cannot link an identity.
    provider.authorization = {
      ...provider.authorization, refreshToken: "new-refresh-token",
      identity: { ...provider.authorization.identity, subject: `${randomUUID()}:first-calendar` },
    };
    const otherPrincipal = await auth.resolve(`Bearer ${other.access_token}`);
    const racing = await oauth.start("calendar", otherPrincipal);
    await oauth.callback(new URL(racing.authorization_url).searchParams.get("state"), "code", undefined, racing.browserSecret);
    const originalConnect = Reflect.get(oauth, "connectCalendar").bind(oauth);
    let release!: () => void;
    let reached!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const paused = new Promise<void>((resolve) => { reached = resolve; });
    Reflect.set(oauth, "connectCalendar", async (flow: unknown) => {
      reached();
      await waiting;
      return originalConnect(flow);
    });
    try {
      const completing = oauth.result(racing.poll_token, `Bearer ${other.access_token}`, racing.browserSecret);
      await Promise.race([paused, completing]);
      await oauth.disconnectCalendar(other.user.id);
      release();
      await assert.rejects(completing, httpStatus(401));
      assert.equal((await oauth.calendarStatus(other.user.id)).connected, false);
      assert.deepEqual((await auth.me(other.user.id)).identities.map(({ provider }) => provider), ["telegram"]);
    } finally {
      release();
      Reflect.set(oauth, "connectCalendar", originalConnect);
    }

    const ended = await oauth.start("link", principal);
    await auth.logout(principal);
    await assert.rejects(oauth.callback(new URL(ended.authorization_url).searchParams.get("state"), "code", undefined, ended.browserSecret), httpStatus(400));
    await assert.rejects(oauth.result(ended.poll_token, `Bearer ${owner.access_token}`, ended.browserSecret), httpStatus(404));
  } finally {
    await database.onModuleDestroy();
    if (previousKey === undefined) delete process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
    else process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = previousKey;
  }
});

test("Google token encryption authenticates ciphertext and provider authorization requests use separate scopes", () => {
  const previousKey = process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
  const previous = [process.env.GOOGLE_CLIENT_ID, process.env.GOOGLE_CLIENT_SECRET, process.env.GOOGLE_REDIRECT_URI];
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = Buffer.alloc(32, 9).toString("base64");
  process.env.GOOGLE_CLIENT_ID = "client-id";
  process.env.GOOGLE_CLIENT_SECRET = "client-secret";
  process.env.GOOGLE_REDIRECT_URI = "http://localhost:8000/api/auth/google/callback";
  try {
    const cipher = new GoogleTokenCipher();
    const value = cipher.encrypt("refresh-token");
    assert.equal(cipher.decrypt(value), "refresh-token");
    const [iv, tag, body] = value.split(".");
    const altered = Buffer.from(body, "base64url");
    altered[0] ^= 1;
    assert.throws(() => cipher.decrypt([iv, tag, altered.toString("base64url")].join(".")));
    const provider = new GoogleProviderService();
    const login = new URL(provider.authorizationUrl("state", "nonce", "challenge", false));
    const calendar = new URL(provider.authorizationUrl("state", "nonce", "challenge", true));
    assert.equal(login.searchParams.get("code_challenge_method"), "S256");
    assert.equal(login.searchParams.get("access_type"), "online");
    assert.ok(!login.searchParams.get("scope")!.includes(CALENDAR_READ_SCOPE));
    assert.ok(calendar.searchParams.get("scope")!.includes(CALENDAR_READ_SCOPE));
    assert.equal(calendar.searchParams.get("access_type"), "offline");
    assert.equal(calendar.searchParams.get("prompt"), "consent select_account");
  } finally {
    if (previousKey === undefined) delete process.env.GOOGLE_TOKEN_ENCRYPTION_KEY;
    else process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = previousKey;
    ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"].forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name]; else process.env[name] = previous[index];
    });
  }
});

test("companion requires the callback receipt and the initiating companion to deliver a session", async () => {
  const { database, oauth } = await setup();
  try {
    const flow = await oauth.start("companion_login");
    const state = new URL(flow.authorization_url).searchParams.get("state");
    const result = await oauth.callback(state, "code", undefined);
    assert.match(result.receipt!, /^[0-9A-F]{12}$/);
    await assert.rejects(oauth.callback(state, "code", undefined), httpStatus(400));
    assert.deepEqual(await oauth.result(flow.poll_token, undefined, flow.browserSecret), { status: "pending" });
    await assert.rejects(oauth.result(flow.poll_token, undefined, undefined, result.receipt), httpStatus(401));
    await assert.rejects(oauth.result(flow.poll_token, undefined, flow.browserSecret, "wrong"), httpStatus(401));
    const receipt = result.receipt!.match(/.{4}/g)!.join("-");
    assert.equal((await oauth.result(flow.poll_token, undefined, flow.browserSecret, receipt)).status, "authorized");
    assert.equal((await oauth.result(flow.poll_token, undefined, flow.browserSecret, receipt)).status, "delivered");
  } finally { await database.onModuleDestroy(); }
});

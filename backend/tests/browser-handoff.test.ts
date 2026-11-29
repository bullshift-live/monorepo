import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { HttpException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { AuthService } from "../src/auth/auth.service";
import { BrowserHandoffService } from "../src/auth/browser-handoff.service";

test("browser handoff transfers the same account once and rejects expired or revoked origin sessions", async () => {
  const db = new DatabaseService();
  const auth = new AuthService(db);
  const handoff = new BrowserHandoffService(db, auth);
  const unauthorized = (error: unknown) => error instanceof HttpException && error.getStatus() === 401;
  const seed = randomUUID();
  const userIds: string[] = [];
  try {
    await db.onModuleInit();
    const alice = await auth.authenticateIdentity({ provider: "telegram", subject: `${seed}:42`, name: "Alice" });
    userIds.push(alice.user.id);
    const bob = await auth.authenticateIdentity({ provider: "telegram", subject: `${seed}:43`, name: "Bob" });
    userIds.push(bob.user.id);
    const principal = await auth.resolve(`Bearer ${alice.access_token}`);
    await assert.rejects(handoff.create({ ...principal, userId: bob.user.id }), unauthorized);
    const challenge = await handoff.create(principal);
    assert.match(challenge.code, /^[A-HJ-NP-Z2-9]{4}(?:-[A-HJ-NP-Z2-9]{4}){2}$/);
    const stored = (await db.query<{ code_hash: string; user_id: string }>("SELECT code_hash,user_id FROM browser_handoffs WHERE user_id=$1::uuid", [alice.user.id])).rows[0];
    assert.equal(stored.code_hash, createHash("sha256").update(challenge.code.replace(/-/g, "")).digest("hex"));
    assert.equal(stored.user_id, alice.user.id);
    const attempts = await Promise.allSettled([handoff.claim(challenge.code), handoff.claim(challenge.code)]);
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    const success = attempts.find((result) => result.status === "fulfilled");
    assert.ok(success && success.status === "fulfilled");
    const browser = await auth.resolve(`Bearer ${success.value.access_token}`);
    assert.equal(browser.userId, alice.user.id);
    assert.notEqual(browser.sessionId, principal.sessionId);
    assert.notEqual(browser.userId, bob.user.id);
    await assert.rejects(handoff.claim(challenge.code), unauthorized);

    const bobPrincipal = await auth.resolve(`Bearer ${bob.access_token}`);
    const expiredOrigin = await handoff.create(bobPrincipal);
    await db.query("UPDATE app_sessions SET expires_at=now()-interval '1 second' WHERE id=$1::uuid", [bobPrincipal.sessionId]);
    await assert.rejects(handoff.claim(expiredOrigin.code), unauthorized);

    const expired = await handoff.create(principal);
    await db.browserHandoff.updateMany({ where: { userId: alice.user.id }, data: { expiresAt: new Date(0) } });
    await assert.rejects(handoff.claim(expired.code), unauthorized);

    const loggedOut = await handoff.create(principal);
    await auth.logout(principal);
    await assert.rejects(handoff.claim(loggedOut.code), unauthorized);
    // Logout of the source doesn't delete a legitimately claimed browser session.
    assert.equal((await auth.resolve(`Bearer ${success.value.access_token}`)).userId, alice.user.id);
    await assert.rejects(handoff.create(principal), unauthorized);
    await assert.rejects(handoff.create({ ...principal, kind: "device", deviceId: principal.sessionId }), unauthorized);
    await assert.rejects(handoff.claim("NOT-A-VALID-CODE"), unauthorized);
  } finally {
    await db.appUser.deleteMany({ where: { id: { in: userIds } } });
    await db.onModuleDestroy();
  }
});

import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash, randomUUID } from "node:crypto";
import { HttpException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { AuthService } from "../src/auth/auth.service";
import { DevicesService } from "../src/devices/devices.service";

test("verified provider identities bind explicitly, sessions expire and devices cannot impersonate accounts", async () => {
  const database = new DatabaseService();
  const auth = new AuthService(database);
  const devices = new DevicesService(database);
  const isStatus = (status: number) => (error: unknown) => error instanceof HttpException && error.getStatus() === status;
  const seed = randomUUID();
  const userIds = new Set<string>();
  try {
    await database.onModuleInit();
    const aliceIdentity = { provider: "google" as const, subject: `${seed}:google-alice`, email: "alice@example.com", name: "Alice" };
    const alice = await auth.authenticateIdentity(aliceIdentity);
    userIds.add(alice.user.id);
    assert.equal(alice.user.email, "alice@example.com");
    assert.equal(alice.user.preferences.retain_transcript, true);
    const principal = await auth.resolve(`Bearer ${alice.access_token}`);
    assert.equal(principal.userId, alice.user.id);
    const loggedIn = await auth.authenticateIdentity(aliceIdentity);
    assert.equal(loggedIn.user.id, alice.user.id);
    assert.notEqual(loggedIn.access_token, alice.access_token);
    const unrelated = await auth.authenticateIdentity({ ...aliceIdentity, subject: `${seed}:google-someone-else` });
    userIds.add(unrelated.user.id);
    assert.notEqual(unrelated.user.id, alice.user.id, "matching email must not merge identities");
    const telegramIdentity = { provider: "telegram" as const, subject: `${seed}:123456`, name: "Alice TG" };
    await auth.linkIdentity(alice.user.id, telegramIdentity);
    assert.equal((await auth.authenticateIdentity(telegramIdentity)).user.id, alice.user.id);
    await assert.rejects(auth.linkIdentity(unrelated.user.id, telegramIdentity), isStatus(409));
    await assert.rejects(auth.linkIdentity(alice.user.id, { ...telegramIdentity, subject: `${seed}:654321` }), isStatus(409));
    const concurrent = await Promise.all([
      auth.authenticateIdentity({ provider: "telegram", subject: `${seed}:999999`, name: "New" }),
      auth.authenticateIdentity({ provider: "telegram", subject: `${seed}:999999`, name: "New" }),
    ]);
    userIds.add(concurrent[0].user.id);
    userIds.add(concurrent[1].user.id);
    assert.equal(concurrent[0].user.id, concurrent[1].user.id);
    assert.deepEqual((await auth.me(alice.user.id)).identities.map((item) => item.provider), ["google", "telegram"]);
    const token = (await database.query<{ token_hash: string }>("SELECT token_hash FROM app_sessions WHERE id=$1::uuid", [principal.sessionId])).rows[0];
    assert.equal(token.token_hash, createHash("sha256").update(alice.access_token).digest("hex"));
    await auth.logout(principal);
    await assert.rejects(auth.resolve(`Bearer ${alice.access_token}`), isStatus(401));
    await database.appSession.updateMany({ where: { userId: alice.user.id }, data: { expiresAt: new Date(0) } });
    await assert.rejects(auth.resolve(`Bearer ${loggedIn.access_token}`), isStatus(401));
    await assert.rejects(auth.resolve(`Bearer ${"a".repeat(43)}`), isStatus(401));

    const pairing = await devices.createPairing();
    await devices.pair(alice.user.id, pairing.code);
    const delivery = await devices.pairingStatus(pairing.poll_token);
    assert.equal(delivery.status, "paired");
    if (delivery.status !== "paired") throw new Error("Pairing failed");
    await assert.rejects(auth.resolve(`Bearer ${delivery.device_token}`), isStatus(401));
    assert.equal((await auth.resolve(`Bearer ${delivery.device_token}`, true)).kind, "device");
    await devices.revoke(alice.user.id, delivery.device.id);
    await assert.rejects(auth.resolve(`Bearer ${delivery.device_token}`, true), isStatus(401));

    await Promise.all([
      auth.updatePreferences(alice.user.id, { language: "en", hint_frequency: "on_demand" }),
      auth.updatePreferences(alice.user.id, { time_zone: "Europe/Moscow" }),
    ]);
    const updated = await auth.me(alice.user.id);
    assert.equal(updated.preferences.time_zone, "Europe/Moscow");
    await assert.rejects(auth.updatePreferences(alice.user.id, { time_zone: "+03:00" }), isStatus(400));
    await assert.rejects(auth.updatePreferences(alice.user.id, { time_zone: "Europe/Missing" }), isStatus(400));
    assert.equal((await auth.updatePreferences(alice.user.id, { time_zone: null })).time_zone, null);
    assert.equal(updated.preferences.language, "en");
    assert.equal(updated.preferences.retain_transcript, true);
    await assert.rejects(auth.updatePreferences(alice.user.id, { retain_transcript: "false" }), isStatus(400));
    await assert.rejects(auth.updatePreferences(alice.user.id, { language: "fr" }), isStatus(400));
  } finally {
    await database.appUser.deleteMany({ where: { id: { in: [...userIds] } } });
    await database.onModuleDestroy();
  }
});

test("legacy account preferences are complete on login, refresh and partial update", async () => {
  const db = new DatabaseService();
  const auth = new AuthService(db);
  const id = randomUUID();
  try {
    await db.appUser.create({data:{id,name:"Legacy",preferences:{language:"en"}}});
    const expected = {language:"en", hint_frequency:"rare", retain_transcript:true,
      hint_types:["fact_check","question","goal","tactic","progress"]};
    assert.deepEqual((await auth.issueSessionForUser(id)).user.preferences, expected);
    assert.deepEqual((await auth.me(id)).preferences, expected);
    assert.deepEqual(await auth.updatePreferences(id,{retain_transcript:false,hint_types:[]}),
      {...expected,retain_transcript:false,hint_types:[]});
    assert.deepEqual((await auth.me(id)).preferences, {...expected,retain_transcript:false,hint_types:[]});
  } finally {
    await db.appUser.deleteMany({where:{id}});
    await db.$disconnect();
  }
});

test("assistant language persists separately from conversation language", async () => {
  const db = new DatabaseService();
  const auth = new AuthService(db);
  const id = randomUUID();
  try {
    await db.appUser.create({ data: { id, name: "Bilingual", preferences: { language: "ru" } } });

    const saved = await auth.updatePreferences(id, { assistant_language: "en" });
    assert.equal(saved.assistant_language, "en");
    assert.equal(saved.language, "ru");

    await auth.updatePreferences(id, { language: "en" });
    await auth.updatePreferences(id, { language: "ru" });
    const { preferences } = await auth.me(id);
    assert.equal(preferences.assistant_language, "en");
    assert.equal(preferences.language, "ru");
    await assert.rejects(auth.updatePreferences(id, { assistant_language: "fr" }),
      (error: unknown) => error instanceof HttpException && error.getStatus() === 400);
    assert.equal((await auth.updatePreferences(id, { assistant_language: null })).assistant_language, undefined);
    assert.equal((await auth.me(id)).preferences.assistant_language, undefined);
  } finally {
    await db.appUser.deleteMany({ where: { id } });
    await db.$disconnect();
  }
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { ConflictException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { TelegramSessionStore } from "../src/telegram/telegram-session.store";

test("Telegram session store encrypts and verifies bearer tokens", async () => {
  const previousKey = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
  process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString(
    "base64"
  );
  const db = new DatabaseService();
  const store = new TelegramSessionStore(db);
  try {
    await store.onModuleInit();
    const created = await store.create("mtproto-session-secret", {
      id: "42",
      username: "test-user",
    });

    assert.equal(created.telegramSession, "mtproto-session-secret");
    assert.equal(created.token.length, 43);
    assert.notEqual(created.token, created.telegramSession);
    assert.deepEqual(await store.resolve(created.token), {
      sessionId: created.sessionId,
      telegramSession: "mtproto-session-secret",
      user: { id: "42", username: "test-user" },
    });
    assert.equal(await store.resolve("invalid-token"), undefined);
    await store.setSelectedChatIds(created.sessionId, ["2", "1"]);
    const changes = await Promise.allSettled([
      store.setSelectedChatIds(created.sessionId, ["1"], ["1", "2"]),
      store.setSelectedChatIds(created.sessionId, ["2"], ["2", "1"]),
    ]);
    assert.equal(changes.filter(c => c.status === "fulfilled").length, 1);
    const conflict = changes.find(c => c.status === "rejected");
    assert.ok(conflict?.status === "rejected" && conflict.reason instanceof ConflictException);
    const granted = await store.getSelectedChatIds(created.sessionId);
    assert.equal(granted.length, 1);
    await assert.rejects(store.setSelectedChatIds(created.sessionId, ["1", "2"], []), ConflictException);
    assert.deepEqual(await store.getSelectedChatIds(created.sessionId), granted);
    assert.equal(await store.revokeById(created.sessionId), true);
    assert.equal(await store.resolve(created.token), undefined);
  } finally {
    await store.onModuleDestroy();
    await db.onModuleDestroy();
    if (previousKey === undefined)
      delete process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
    else process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = previousKey;
  }
});

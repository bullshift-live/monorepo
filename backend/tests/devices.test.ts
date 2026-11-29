import "reflect-metadata";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { test } from "node:test";
import { HttpException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { DevicesService } from "../src/devices/devices.service";

test("device pairing is single-use, scoped to owner, expires and stores only token hashes", async () => {
  const db = new DatabaseService();
  const alice = randomUUID();
  const bob = randomUUID();
  const service = new DevicesService(db);
  try {
    await db.onModuleInit();
    await db.appUser.createMany({ data: [{ id: alice, name: "Alice" }, { id: bob, name: "Bob" }] });
    const challenge = await service.createPairing("My glasses");
    assert.match(challenge.code, /^\d{8}$/);
    assert.deepEqual(await service.pairingStatus(challenge.poll_token), { status: "pending" });

    const attempts = await Promise.allSettled([
      service.pair(alice, challenge.code),
      service.pair(bob, challenge.code),
    ]);
    assert.equal(attempts.filter((result) => result.status === "fulfilled").length, 1);
    const owner = attempts[0].status === "fulfilled" ? alice : bob;
    const other = owner === alice ? bob : alice;
    const pollResponses = await Promise.all([
      service.pairingStatus(challenge.poll_token),
      service.pairingStatus(challenge.poll_token),
    ]);
    const delivery = pollResponses.find((response) => response.status === "paired");
    assert.ok(delivery && delivery.status === "paired");
    assert.match(delivery.device_token, /^dev_[A-Za-z0-9_-]{43}$/);
    assert.equal(pollResponses.filter((response) => response.status === "delivered").length, 1);
    const stored = await db.query<{ token_hash: string }>(
      "SELECT token_hash FROM devices WHERE id = $1::uuid", [delivery.device.id]
    );
    assert.equal(stored.rows[0].token_hash, createHash("sha256").update(delivery.device_token).digest("hex"));
    assert.equal((await service.list(owner)).length, 1);
    assert.deepEqual(await service.list(other), []);
    await assert.rejects(service.revoke(other, delivery.device.id), (error: unknown) =>
      error instanceof HttpException && error.getStatus() === 404
    );
    await service.revoke(owner, delivery.device.id);
    assert.deepEqual(await service.list(owner), []);

    const pending = await service.createPairing();
    const pendingDevice = await service.pair(alice, pending.code);
    await assert.rejects(service.revoke(bob, pendingDevice.device_id), (error: unknown) =>
      error instanceof HttpException && error.getStatus() === 404
    );
    await service.revoke(alice, pendingDevice.device_id);
    await assert.rejects(service.pairingStatus(pending.poll_token), (error: unknown) =>
      error instanceof HttpException && error.getStatus() === 404
    );
    assert.deepEqual(await service.list(alice), []);

    // Both serializations are safe: revoke before polling cancels delivery;
    // polling before revoke can return a token but it is immediately invalidated.
    for (const pollFirst of [true, false]) {
      const racing = await service.createPairing();
      const claimed = await service.pair(alice, racing.code);
      const operations = pollFirst
        ? [service.pairingStatus(racing.poll_token), service.revoke(alice, claimed.device_id)]
        : [service.revoke(alice, claimed.device_id), service.pairingStatus(racing.poll_token)];
      const outcomes = await Promise.allSettled(operations);
      assert.equal(outcomes[pollFirst ? 1 : 0].status, "fulfilled");
      const active = await db.query(
        "SELECT id FROM devices WHERE id = $1::uuid AND revoked_at IS NULL", [claimed.device_id]
      );
      assert.deepEqual(active.rows, []);
      await assert.rejects(service.pairingStatus(racing.poll_token), (error: unknown) =>
        error instanceof HttpException && error.getStatus() === 404
      );
    }

    const expired = await service.createPairing();
    await db.query("UPDATE device_pairings SET expires_at = NOW() - INTERVAL '1 second' WHERE id = $1::uuid", [expired.pairing_id]);
    await assert.rejects(service.pair(alice, expired.code), (error: unknown) =>
      error instanceof HttpException && error.getStatus() === 404
    );
    await assert.rejects(service.pairingStatus(expired.poll_token), (error: unknown) =>
      error instanceof HttpException && error.getStatus() === 404
    );
  } finally {
    await db.appUser.deleteMany({ where: { id: { in: [alice, bob] } } });
    await db.onModuleDestroy();
  }
});

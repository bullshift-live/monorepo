import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { wavFromPcm } from "../src/assistant/packet";
import type { SpeakerAttributionService } from "../src/assistant/speaker-calibration";
import type { SpeakerEmbeddingService } from "../src/assistant/speaker-embedding.service";
import { RateLimitService } from "../src/common/rate-limit.service";
import { DatabaseService } from "../src/database/database.service";
import { SpeakerProfileService } from "../src/people/speaker-profile.service";

test("automatic enrollment fills a missing person profile once and preserves a manual replacement", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID(), personId = randomUUID(), model = "test-encoder";
  const auto = { model, embedding: [1,0] }, manual = { model, embedding: [0,1] };
  let calibration = auto;
  const speaker = { calibrateRecording: async () => calibration } as unknown as SpeakerAttributionService;
  const profiles = new SpeakerProfileService(db, speaker, { modelId: model } as SpeakerEmbeddingService, new RateLimitService());
  const input = wavFromPcm(Buffer.alloc(32000).toString("base64"), 16000);
  try {
    await db.appUser.create({ data: { id: userId, name: "test" } });
    await db.person.create({ data: { id: personId, userId, name: "test" } });
    assert.equal(profiles.modelId, model);
    const candidate = await profiles.buildAudioProfile(input);
    assert.deepEqual(candidate, auto);
    assert.deepEqual(await profiles.status(userId, personId), { has_profile: false });
    const enroll = (owner = userId) => db.$transaction(tx => profiles.saveIfAbsent(tx, owner, personId, candidate));
    assert.equal(await enroll(randomUUID()), false);
    assert.deepEqual((await Promise.all([enroll(), enroll()])).sort(), [false, true]);

    calibration = manual;
    await profiles.saveAudio(userId, personId, input);
    assert.equal(await enroll(), false);
    const person = await db.person.findUniqueOrThrow({ where: { id: personId } });
    assert.deepEqual(person.speakerProfiles, { [model]: manual });
    assert.deepEqual(await profiles.remove(userId, personId), { has_profile: false });
  } finally {
    await db.appUser.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  }
});

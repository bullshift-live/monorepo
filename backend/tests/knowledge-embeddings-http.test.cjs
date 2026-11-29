const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
require("reflect-metadata");

test("semantic fallback indexes once, searches only selected documents and rejects stale evidence", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { DatabaseService } = require("../dist/database/database.service");
  const { KnowledgeService } = require("../dist/knowledge/knowledge.service");
  const { KnowledgeEmbeddingsService } = require("../dist/knowledge/knowledge-embeddings.service");
  const db = new DatabaseService();
  const userId = randomUUID();
  t.after(async () => {
    try { await db.appUser.deleteMany({ where: { id: userId } }); } finally { await db.$disconnect(); }
  });
  await db.appUser.create({ data: { id: userId, name: "Semantic selection fixture" } });
  const meeting = await db.meeting.create({ data: { id: randomUUID(), userId, title: "Schedule", type: "negotiation", goals: [{ text: "Review timeline" }] } });
  const used = await db.knowledgeItem.create({ data: { userId, kind: "document", title: "Terms", contentDigest: "revision-one",
    passages: { create: { ordinal: 0, text: "Delivery takes seventeen days.", location: "Paragraph 1" } } } });
  const hidden = await db.knowledgeItem.create({ data: { userId, kind: "document", title: "Unselected",
    passages: { create: { ordinal: 0, text: "Delivery takes twenty days.", location: "Paragraph 1" } } } });
  const batches = [];
  const provider = { model: "knowledge-test", dimensions: 3, isConfigured: () => true,
    embed: async input => { batches.push(input); return input.map(() => [1, 0, 0]); } };
  const index = new KnowledgeEmbeddingsService(db, provider);
  await index.indexBatch();
  await index.indexBatch();
  assert.equal(batches.flat().filter(text => text === "Delivery takes seventeen days.").length, 1);
  const service = new KnowledgeService(db, {}, index);
  const retrieve = () => service.retrieve(userId, meeting.id, "Fulfilment lead time", "manual", false, AbortSignal.timeout(5000));
  assert.deepEqual(await retrieve(), []);
  await service.replace(userId, meeting.id, { ids: [used.id] });
  const hits = await retrieve();
  assert.deepEqual(hits.map(hit => hit.item_id), [used.id]);
  assert.equal(hits[0].excerpt, "Delivery takes seventeen days.");
  assert.notEqual(hits[0].source_id, hidden.id);
  assert.equal((await service.authorized(userId, meeting.id, hits)).length, 1);
  await db.knowledgeItem.update({ where: { id: used.id }, data: { contentDigest: "revised" } });
  assert.deepEqual(await service.authorized(userId, meeting.id, hits), []);
});

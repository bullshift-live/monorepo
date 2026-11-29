require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("the person API serves a monthly behavioral portrait with quoted examples until deselection", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { TelegramPortraitWorker } = require("../dist/telegram/portrait-worker");
  const { TelegramPortraitAttachmentWorker } = require("../dist/telegram/portrait-attachment-worker");
  const { TelegramClientService } = require("../dist/telegram/telegram-client.service");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const worker = app.get(TelegramPortraitWorker);
  const attachments = app.get(TelegramPortraitAttachmentWorker);
  const telegram = app.get(TelegramClientService);
  const manual = "Критерии приёмки и сроки согласования.";
  t.mock.method(attachments, "onApplicationBootstrap", () => {});
  t.mock.method(telegram, "readPortraitAttachment", async () => Buffer.from(manual));
  // Run the real queue explicitly to keep the test independent of polling cadence.
  t.mock.method(worker, "onApplicationBootstrap", () => {});
  const llm = app.get(OpenRouterService);
  t.mock.method(llm, "isConfigured", () => true);
  const date = new Date(Date.now() - 86_400_000);
  const prior = new Date(date.getTime() - 5 * 86_400_000);
  const examples = [
    { message_id: 317, quote: "Какой срок у этой задачи?" },
    { message_id: 319, quote: "Когда нужно сдать?" },
  ];
  const fact = "В разных обсуждениях уточняет срок.";
  const hypothesis = "Возможно, ему важна предсказуемость сроков.";
  let modelInput;
  t.mock.method(llm, "completeJson", async (_system, input) => {
    modelInput = input;
    return { facts: [
      { kind: "behavior", topic_key: "уточняет_сроки", text: fact, evidence: examples },
      { kind: "hypothesis", topic_key: "уточняет_сроки", text: hypothesis, evidence: examples },
    ] };
  });
  let userId;
  let sessionId;
  try {
    await app.listen(0, "127.0.0.1");
    const subject = String(randomBytes(6).readUIntBE(0, 6));
    const account = await app.get(AuthService).authenticateIdentity({provider:"telegram", subject, name:"Owner"});
    userId = account.user.id;
    const peer = "824633";
    const session = await db.telegramSession.create({data:{
      id:randomUUID(), ownerId:userId, telegramUser:{id:subject}, tokenHash:randomBytes(32),
      sessionCiphertext:Buffer.alloc(1), sessionIv:Buffer.alloc(12), sessionAuthTag:Buffer.alloc(16),
    }});
    sessionId = session.id;
    await db.appUser.update({where:{id:userId},data:{personalTelegramEnabled:true}});
    const person = await db.person.create({data:{id:randomUUID(),userId,name:"Contact",notes:"Моя заметка"}});
    await db.personIdentity.create({data:{userId,personId:person.id,provider:"telegram",externalId:peer}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId:peer}});
    await db.telegramContextMessage.createMany({data: [
      { messageId: 317, sentAt: prior, outgoing: false, body: examples[0].quote },
      { messageId: 318, sentAt: date, outgoing: true, body: "Посмотри следующую задачу." },
      { messageId: 319, sentAt: date, outgoing: false, body: examples[1].quote },
    ].map(message => ({ ...message, userId, sessionId, chatId: peer, invitationEligible: true, portraitSourceVerified: true }))});
    await db.telegramContextMessage.create({data:{userId,sessionId,chatId:peer,messageId:320,sentAt:date,outgoing:false,
      body:"",invitationEligible:false,portraitSourceVerified:true,
      portraitAttachment:{id:"22",name:"manual.md",mime:"text/markdown",size:Buffer.byteLength(manual)}}});
    await db.telegramContextCursor.updateMany({where:{userId,sessionId,chatId:peer},data:{accessHash:"444"}});
    t.mock.getter(telegram,"contextSyncConfigured",() => true);
    assert.equal(await attachments.runOnce(),true);
    assert.equal(await worker.runOnce(),true);
    assert.ok(modelInput, "the portrait model received the month's archive");
    for (const example of examples) assert.ok(modelInput.includes(example.quote));
    assert.ok(modelInput.includes("Посмотри следующую задачу."));
    const attachmentMessage = JSON.parse(modelInput).messages.find(m => m.id === 320);
    assert.ok(attachmentMessage, "the downloaded file was included in the month");
    assert.equal(attachmentMessage.author, "contact");
    assert.equal(attachmentMessage.text, "");
    assert.deepEqual(attachmentMessage.attachment,{name:"manual.md", text:manual});
    async function detail() {
      const response = await fetch((await app.getUrl()) + "/api/people/" + person.id,
        {headers:{Authorization:"Bearer " + account.access_token}});
      assert.equal(response.status,200);
      return response.json();
    }
    const decision = "Согласовали дату запуска пилота.";
    await db.knowledgeItem.create({data:{userId,personId:person.id,kind:"decision",status:"ready",title:decision}});
    const card = await detail();
    assert.deepEqual(card.agreements,[decision]);
    assert.deepEqual(card.open_commitments,[]);
    assert.ok(!card.telegram_portrait.summary.includes(decision));
    assert.ok(card.telegram_portrait.summary.includes(fact));
    assert.ok(card.telegram_portrait.summary.includes(hypothesis));
    assert.equal(card.telegram_portrait.about, card.telegram_portrait.summary);
    assert.equal(card.telegram_portrait.about_status, "ready");
    assert.deepEqual(card.telegram_portrait.sections.behavior, [fact]);
    assert.deepEqual(card.telegram_portrait.sections.hypotheses, [hypothesis]);
    for (const kind of ["behavior", "hypothesis"]) {
      const item = card.telegram_portrait.facts.find(f => f.kind === kind);
      assert.deepEqual(item.evidence.map(e => [e.message_id, e.chat_id, e.quote, e.sent_at]).sort((a,b) => a[0]-b[0]),
        examples.map((e,i) => [e.message_id, peer, e.quote, [prior,date][i].toISOString()]));
    }
    assert.equal(card.notes,"Моя заметка");
    await db.telegramSelectedChat.deleteMany({where:{sessionId,chatId:peer}});
    const revoked = (await detail()).telegram_portrait;
    assert.equal(revoked.about_status, "insufficient");
    assert.equal(revoked.about, "");
    assert.equal(revoked.summary, "");
    assert.deepEqual(revoked.facts, []);
    assert.ok(Object.values(revoked.sections).every(items => items.length === 0));
  } finally {
    if (sessionId) await db.telegramSession.deleteMany({where:{id:sessionId}});
    if (userId) await db.appUser.deleteMany({where:{id:userId}});
    await app.close();
  }
});

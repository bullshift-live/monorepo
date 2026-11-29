import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { claimPortraitBatch, finishPortraitBatch } from "../src/telegram/portrait-store";

import { TelegramPortraitWorker } from "../src/telegram/portrait-worker";
import type { OpenRouterService } from "../src/llm/openrouter.service";

test("Telegram portraits use a monthly snapshot and fence edits, deletion, revocation and concurrent extraction", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID(), sessionId = randomUUID(), personId = randomUUID();
  const subject = String(randomBytes(6).readUIntBE(0, 6)), chatId = "4839201";
  const facts = () => db.$queryRaw<{ text: string }[]>`SELECT text FROM telegram_person_portrait_facts
    WHERE person_id=${personId}::uuid ORDER BY message_id`;
  try {
    await db.appUser.create({ data: { id: userId, name: "Account", personalTelegramEnabled: true } });
    await db.telegramSession.create({ data: { id: sessionId, ownerId: userId, telegramUser: { id: subject },
      tokenHash: randomBytes(32), sessionCiphertext: randomBytes(1), sessionIv: randomBytes(12), sessionAuthTag: randomBytes(16) } });
    await db.authIdentity.create({ data: { userId, provider: "telegram", subject, name: "Owner" } });
    await db.person.create({ data: { id: personId, userId, name: "Contact" } });
    await db.personIdentity.create({ data: { userId, provider: "telegram", externalId: chatId, personId } });
    await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
    const add = (messageId: number, body: string, outgoing = false, invitationEligible = true, portraitSourceVerified = true) =>
      db.telegramContextMessage.create({ data: { userId, sessionId, chatId, messageId, body, outgoing, invitationEligible, portraitSourceVerified, sentAt: new Date() } });
    await add(99, "Outside the month");
    await db.telegramContextMessage.updateMany({ where: { userId, messageId: 99 }, data: { sentAt: new Date(Date.now() - 31 * 86400000) } });
    await add(98, "Before this grant's selected history boundary");
    await db.telegramContextMessage.updateMany({ where: { userId, messageId: 98 }, data: { sentAt: new Date(Date.now() - 4 * 86400000) } });
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=now()-interval '2 days' WHERE user_id=${userId}::uuid`;
    await add(100, "I design spacecraft");
    await add(101, "I manage a restaurant", false, false);
    await add(102, "Can we meet?", true);
    await add(103, "Legacy source", false, true, false);
    const claims = (await Promise.all([claimPortraitBatch(db), claimPortraitBatch(db)])).filter(c => c !== null);
    assert.equal(claims.length, 1);
    const [batch] = claims;
    assert.deepEqual(batch.messages.map(m => m.id), [100,102]);
    await db.telegramContextMessage.updateMany({ where: { userId, messageId: 100 }, data: { body: "I design aircraft" } });
    const role = (message_id: number, text: string, quote = "I design aircraft") => ({
      message_id, kind: "behavior", text, evidence: [{ message_id, quote }],
    });
    await finishPortraitBatch(db, batch, [role(100, "stale")]);
    assert.deepEqual(await facts(), []);
    const edited = await claimPortraitBatch(db);
    assert.ok(edited);
    await finishPortraitBatch(db, edited, [role(100, "Engineer")]);
    assert.deepEqual(await facts(), [{ text: "Engineer" }]);
    assert.equal(await claimPortraitBatch(db), null);
    await db.telegramContextMessage.updateMany({ where: { userId, messageId: 100 }, data: { verifiedAt: new Date() } });
    assert.equal(await claimPortraitBatch(db), null);
    await db.telegramContextMessage.updateMany({ where: { userId, messageId: 103 }, data: { portraitSourceVerified: true } });
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_monthly_due=now() WHERE user_id=${userId}::uuid`;
    const verified = await claimPortraitBatch(db);
    assert.ok(verified);
    assert.deepEqual(verified.messages.map(m => m.id), [100,102,103]);
    await finishPortraitBatch(db, verified, [role(103, "Architect", "Legacy source")]);
    await db.telegramContextMessage.updateMany({ where: { userId, messageId: 103 }, data: { portraitSourceVerified: false } });
    assert.deepEqual(await facts(), []);
    await add(1, "I teach physics");
    const older = await claimPortraitBatch(db);
    assert.ok(older);
    assert.deepEqual(older.messages.map(m => m.id), [100,102,1]);
    await db.telegramSelectedChat.delete({ where: { sessionId_chatId: { sessionId, chatId } } });
    await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
    await finishPortraitBatch(db, older, [role(1, "Teacher")]);
    assert.deepEqual(await facts(), []);
    await add(100, "I design spacecraft");
    const renewed = await claimPortraitBatch(db);
    assert.ok(renewed);
    const who = { userId, provider: "telegram", externalId: chatId };
    await db.personIdentity.deleteMany({ where: who });
    const replacement = await db.person.create({ data: { id: randomUUID(), userId, name: "Replacement" } });
    await db.personIdentity.create({ data: { ...who, personId: replacement.id } });
    assert.equal(await db.telegramContextMessage.count({ where: { userId, sessionId, chatId } }), 0);
    await add(100, "I teach music");
    await finishPortraitBatch(db, renewed, [role(100, "Old identity")]);
    const relinked = await claimPortraitBatch(db);
    assert.ok(relinked);
    assert.notEqual(relinked.grant_id, renewed.grant_id);
    assert.equal(relinked.person_id, replacement.id);
    assert.deepEqual(relinked.messages.map(m => m.body), ["I teach music"]);
    await finishPortraitBatch(db, relinked, [role(100, "Musician", "I teach music")]);
    assert.deepEqual(await facts(), []);
    await db.personIdentity.updateMany({ where: who, data: { personId } });
    assert.deepEqual(await facts(), []);
    const moved = await claimPortraitBatch(db);
    assert.ok(moved);
    assert.equal(moved.person_id, personId);
    await finishPortraitBatch(db, moved, [role(100, "Musician", "I teach music")]);
    assert.deepEqual(await facts(), [{ text: "Musician" }]);

    await add(101, "Forwarded caption", false, false);
    await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment='{"name":"plan.pdf"}'
      WHERE user_id=${userId}::uuid AND message_id=101`;
    await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment_text='PDF contents'
      WHERE user_id=${userId}::uuid AND message_id=101`;
    assert.equal(await claimPortraitBatch(db), null); // fresh arrivals are coalesced
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_monthly_due=now() WHERE user_id=${userId}::uuid`;
    const withFile = await claimPortraitBatch(db);
    assert.ok(withFile);
    assert.equal(withFile.messages[1].body, "");
    assert.deepEqual(withFile.messages[1].attachment, { name:"plan.pdf",text:"PDF contents" });
    await add(102, "Another observation");
    await finishPortraitBatch(db, withFile, [
      role(100, "Musician", "I teach music"), role(101, "From file", "PDF contents"),
      role(101, "From caption", "Forwarded caption"),
    ]);
    assert.deepEqual(await facts(), [{ text: "Musician" }]);
    const [saved] = await db.$queryRaw<{ evidence: { message_id: number; quote: string; sent_at: string }[] }[]>`
      SELECT evidence FROM telegram_person_portrait_facts WHERE person_id=${personId}::uuid`;
    assert.deepEqual(saved.evidence.map(ref => [ref.message_id,ref.quote,new Date(ref.sent_at).toISOString()]),
      [[100,"I teach music",withFile.messages[0].sent_at.toISOString()]]);
    const [queued] = await db.$queryRaw<{ refresh: boolean }[]>`SELECT
      portrait_monthly_due BETWEEN now()+interval '5 hours' AND now()+interval '7 hours' AS refresh
      FROM telegram_context_cursors WHERE user_id=${userId}::uuid`;
    assert.equal(queued.refresh, true);
    await db.telegramContextMessage.deleteMany({ where: { userId, messageId: 101 } });
    assert.deepEqual(await facts(), []); // the removed file was context, not a citation

    const restricted = await claimPortraitBatch(db);
    assert.ok(restricted);
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=clock_timestamp() WHERE user_id=${userId}::uuid`;
    await finishPortraitBatch(db, restricted, [role(100,"Must not be republished","I teach music")]);
    assert.deepEqual(await facts(), []);
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=now()-interval '2 days' WHERE user_id=${userId}::uuid`;
    const withoutFile = await claimPortraitBatch(db);
    assert.ok(withoutFile);
    assert.deepEqual(withoutFile.messages.map(m => m.id), [100,102]);
    await finishPortraitBatch(db, withoutFile, [role(100, "Musician", "I teach music")]);
    const dueNow = () => db.$executeRaw`UPDATE telegram_context_cursors SET portrait_monthly_due=now() WHERE user_id=${userId}::uuid`;
    const soon = async () => (await db.$queryRaw<{soon: boolean}[]>`SELECT
      portrait_monthly_due BETWEEN now()+interval '30 seconds' AND now()+interval '90 seconds' AS soon
      FROM telegram_context_cursors WHERE user_id=${userId}::uuid`)[0].soon;
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,
      sent_at,outgoing,body,invitation_eligible,portrait_source_verified,portrait_attachment)
      VALUES (${userId}::uuid,${sessionId}::uuid,${chatId},105,now(),false,'See my plan',true,true,'{"name":"plan.pdf"}')`;
    await dueNow();
    const analyzingCaption = await claimPortraitBatch(db);
    assert.ok(analyzingCaption);
    await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment_text='First extraction'
      WHERE user_id=${userId}::uuid AND message_id=105`;
    assert.deepEqual(await facts(), [{text:"Musician"}]); // the first extraction only adds context
    assert.equal(await claimPortraitBatch(db), null); // lease remains with the current worker
    await finishPortraitBatch(db, analyzingCaption, []);
    assert.equal(await soon(), true); // enrichment arrived during a run that produced no conclusions

    await dueNow();
    const empty = await claimPortraitBatch(db);
    assert.ok(empty);
    await finishPortraitBatch(db,empty,[]);
    await add(106,"A new turn after the empty snapshot");
    assert.equal(await soon(), true); // enrichment after an empty run also gets a prompt refresh

    await dueNow();
    const enriched = await claimPortraitBatch(db);
    assert.ok(enriched);
    assert.deepEqual(enriched.messages.find(m => m.id===105)?.attachment, { name:"plan.pdf", text:"First extraction" });
    await finishPortraitBatch(db,enriched,[role(100,"Musician","I teach music")]);
    await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment_text='Corrected extraction'
      WHERE user_id=${userId}::uuid AND message_id=105`;
    assert.deepEqual(await facts(), []); // a correction retracts previously published context
    const corrected = await claimPortraitBatch(db);
    assert.ok(corrected);
    await finishPortraitBatch(db,corrected,[role(100,"Musician","I teach music")]);
    await db.telegramContextMessage.updateMany({where:{userId,messageId:105},data:{body:"A different caption"}});
    assert.deepEqual(await facts(), []); // caption edits still invalidate immediately
    const changedCaption = await claimPortraitBatch(db);
    assert.ok(changedCaption);
    await finishPortraitBatch(db,changedCaption,[role(100,"Musician","I teach music")]);
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_valid_until=now()-interval '1 second'
      WHERE user_id=${userId}::uuid`;
    assert.deepEqual(await facts(), []); // time alone can invalidate a snapshot before the worker polls

    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_monthly_due=now() WHERE user_id=${userId}::uuid`;
    let calls = 0;
    const llm = {isConfigured: () => true, completeJson: async () => {
      calls++;
      if (calls === 1) {
        await db.telegramSelectedChat.delete({ where: { sessionId_chatId: {sessionId, chatId} } });
        throw Object.assign(new Error("context exceeded"), {name:"OpenRouterContextLengthError"});
      }
      return {episodes:[], facts:[]};
    }};
    const worker = new TelegramPortraitWorker(db, llm as unknown as OpenRouterService);
    assert.equal(await worker.runOnce(), true);
    assert.equal(calls, 1, "after revocation the worker must not send any remaining part of this chat");
  } finally {
    await db.appUser.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  }
});

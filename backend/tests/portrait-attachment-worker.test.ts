import "reflect-metadata";
import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {test} from "node:test";
import {BadRequestException} from "@nestjs/common";
import {DatabaseService} from "../src/database/database.service";
import {TelegramPortraitAttachmentWorker, type PortraitAttachmentJob} from "../src/telegram/portrait-attachment-worker";

test("attachment jobs require a live grant and verified month; leases fence replicas, edited files and retries", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl: process.env.MCP_TEST_DATABASE_URL});
  const user = randomUUID(), person = randomUUID(), session = randomUUID();
  const subject = String(randomBytes(6).readUIntBE(0,6)), chat = "4859201";
  const attachment = {id:"123", mime:"text/plain", name:"design.txt", size:4};
  const put = (id: number, age = 0, verified = true) => db.$executeRaw`
    INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,body,outgoing,portrait_source_verified,portrait_attachment)
      VALUES(${user}::uuid,${session}::uuid,${chat},${id},now()-${age} * interval '1 day','',false,${verified},${JSON.stringify(attachment)}::jsonb)`;
  const status = async (id: number) => (await db.$queryRaw<{text: string|null; due: Date|null; attempts: number}[]>`
    SELECT portrait_attachment_text AS text, portrait_attachment_due AS due, portrait_attachment_attempts AS attempts
    FROM telegram_context_messages WHERE user_id=${user}::uuid AND message_id=${id}`)[0];
  const historyDays = process.env.TELEGRAM_PORTRAIT_HISTORY_DAYS;
  let descriptions = 0;
  const llm = {
    isConfigured: () => true,
    async describeAttachment() {
      descriptions++;
      await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment=NULL WHERE user_id=${user}::uuid AND message_id=7`;
      return "obsolete photo description";
    },
  };
  let downloaded = 0;
  let reselected = false;
  const replacementPerson = randomUUID();
  const telegram = {
    contextSyncConfigured: true,
    async readPortraitAttachment(job: PortraitAttachmentJob, _signal: AbortSignal, stillAuthorized: () => Promise<boolean>) {
      assert.ok(await stillAuthorized());
      downloaded++;
      assert.equal(job.access_hash, "419");
      assert.equal(job.attachment.id, attachment.id);
      if (job.message_id === 4) {
        // A replaced attachment from the same message arrives during download.
        await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment=NULL WHERE user_id=${user}::uuid AND message_id=4`;
      }
      if (job.message_id === 5) throw new Error("Temporary connection failure");
      if (job.message_id === 6) throw new BadRequestException("Unreadable attachment");
      if (job.message_id === 8 && !reselected) {
        reselected = true;
        await db.telegramSelectedChat.delete({where:{sessionId_chatId:{sessionId:session,chatId:chat}}});
        await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
        await db.$executeRaw`UPDATE telegram_context_cursors SET access_hash='419' WHERE user_id=${user}::uuid`;
        await put(8); // Same Telegram message ID under the new grant.
        assert.equal(await stillAuthorized(),false);
      }
      if (job.message_id === 9) {
        const replacement = await db.person.create({data:{id:replacementPerson,userId:user,name:"Replacement"}});
        await db.personIdentity.updateMany({where:{userId:user,provider:"telegram",externalId:chat},data:{personId:replacement.id}});
      }
      if (job.message_id === 10) {
        await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=clock_timestamp() WHERE user_id=${user}::uuid`;
        assert.equal(await stillAuthorized(),false);
      }
      return Buffer.from("text");
    },
  };
  const worker = () => new TelegramPortraitAttachmentWorker(db, telegram as never, llm as never);
  try {
    await db.appUser.create({data:{id:user,name:"Owner",personalTelegramEnabled:true}});
    await db.telegramSession.create({data:{id:session,ownerId:user,telegramUser:{id:subject},
      tokenHash:randomBytes(32),sessionCiphertext:randomBytes(1),sessionIv:randomBytes(12),sessionAuthTag:randomBytes(16)}});
    await db.authIdentity.create({data:{userId:user,provider:"telegram",subject,name:"Owner"}});
    await db.person.create({data:{id:person,userId:user,name:"Contact"}});
    await db.personIdentity.create({data:{userId:user,provider:"telegram",externalId:chat,personId:person}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    process.env.TELEGRAM_PORTRAIT_HISTORY_DAYS = "1";
    await put(11,2); // Uninitialized binding: honor the configured bootstrap duration.
    await put(1,31);
    await put(2,0,false);
    await put(3);
    assert.equal(await worker().runOnce(),false);
    await db.$executeRaw`UPDATE telegram_context_cursors SET access_hash='419' WHERE user_id=${user}::uuid`;
    const results = await Promise.all([worker().runOnce(), worker().runOnce()]);
    assert.equal(results.filter(Boolean).length,1);
    assert.equal(downloaded,1);
    assert.deepEqual(await status(3),{text:"text",due:null,attempts:0});
    assert.equal((await status(1)).text,null);
    assert.equal((await status(2)).text,null);
    assert.equal(await worker().runOnce(),false);
    assert.equal((await status(11)).text,null);
    process.env.TELEGRAM_PORTRAIT_HISTORY_DAYS = "30";
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=now()-interval '1 day' WHERE user_id=${user}::uuid`;
    assert.equal(await worker().runOnce(),false);
    await put(4);
    await worker().runOnce();
    assert.deepEqual(await status(4),{text:null,due:null,attempts:0});
    await put(5);
    await worker().runOnce();
    const retry = await status(5);
    assert.equal(retry.attempts,1);
    assert.ok(retry.due && retry.due.getTime() > Date.now());
    await put(6);
    await worker().runOnce();
    assert.equal((await status(6)).due,null);
    await put(7);
    await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment=${JSON.stringify({...attachment, name:"photo.jpg", mime:"image/jpeg"})}::jsonb
      WHERE user_id=${user}::uuid AND message_id=7`;
    await worker().runOnce();
    assert.equal(descriptions, 1);
    assert.deepEqual(await status(7),{text:null,due:null,attempts:0});
    await put(8);
    await worker().runOnce();
    assert.equal((await status(8)).text,null);
    // The old lease cannot publish into the replacement cursor/row, while a new lease can.
    await worker().runOnce();
    assert.equal((await status(8)).text,"text");
    await put(9);
    await worker().runOnce();
    assert.equal((await db.personIdentity.findFirstOrThrow({where:{userId:user,externalId:chat}})).personId,replacementPerson);
    assert.equal((await status(9))?.text ?? null,null);
    await put(10);
    await db.$executeRaw`UPDATE telegram_context_messages SET portrait_attachment=${JSON.stringify({...attachment, name:"photo.jpg", mime:"image/jpeg"})}::jsonb
      WHERE user_id=${user}::uuid AND message_id=10`;
    await worker().runOnce();
    assert.equal(descriptions,1);
    assert.equal((await status(10)).text,null);
  } finally {
    if (historyDays === undefined) delete process.env.TELEGRAM_PORTRAIT_HISTORY_DAYS;
    else process.env.TELEGRAM_PORTRAIT_HISTORY_DAYS = historyDays;
    await db.appUser.deleteMany({where:{id:user}});
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.$disconnect();
  }
});

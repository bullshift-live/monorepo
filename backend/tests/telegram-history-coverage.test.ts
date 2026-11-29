import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { cachedMeetingHistory } from "../src/telegram/telegram-context-history";

test("meeting notes cover the downloaded timeline, honor specific instructions, and keep short chats intact", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID(), sessionId = randomUUID(), subject = randomUUID(), personId = randomUUID(), meetingId = randomUUID();
  const chatId = "4321";
  try {
    await db.appUser.create({data:{id:userId,name:"Owner"}});
    await db.authIdentity.create({data:{userId,provider:"telegram",subject,name:"Owner"}});
    await db.person.create({data:{id:personId,userId,name:"Participant"}});
    await db.telegramSession.create({data:{id:sessionId,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.personIdentity.create({data:{userId,personId,provider:"telegram",externalId:chatId}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId}});
    await db.meeting.create({data:{id:meetingId,userId,personId,title:"Weekly meeting",type:"negotiation",
      instructions:"Discuss escrow", goals:[{id:randomUUID(),text:"Set agenda",status:"pending"}]}});
    const [grant] = await db.$queryRaw<{grant_id:string}[]>`UPDATE telegram_context_cursors
      SET checked=true,fresh_until=now()+interval '1 day' WHERE user_id=${userId}::uuid RETURNING grant_id`;
    const history = () => cachedMeetingHistory(db,userId,meetingId,sessionId,chatId,grant.grant_id);
    async function add(min: number, max: number, padding: number) {
      await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body)
        SELECT ${userId}::uuid,${sessionId}::uuid,${chatId},id,'2025-01-01'::timestamptz+id*interval '1 minute',false,
          'line-' || id || ';' || repeat('x',${padding}::int) || CASE WHEN id=321 THEN ' escrow' ELSE '' END
        FROM generate_series(${min}::int,${max}::int) id`;
    }
    await add(1,100,0);
    const short = (await history())!;
    assert.equal(short.split("\n").length,100);
    await add(101,1200,1500);
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body)
      SELECT ${userId}::uuid,${sessionId}::uuid,${chatId},id,now(),false,'' FROM generate_series(1201,1900) id`;
    const large = (await history())!;
    assert.ok(large.length<=20_000);
    const ids = [...large.matchAll(/line-(\d+);/g)].map(m => Number(m[1]));
    assert.ok(ids.includes(1),"first archived exchange");
    assert.ok(ids.includes(321),"early instruction-specific exchange");
    assert.match(large,/escrow/);
    assert.ok(ids.some(id => id>400 && id<800),"middle of the archive");
    assert.ok(ids.includes(1200),"most recent exchange");
    assert.deepEqual(ids,[...new Set(ids)].sort((a,b) => a-b));
  } finally {
    await db.telegramSession.deleteMany({where:{id:sessionId}});
    await db.appUser.deleteMany({where:{id:userId}});
    await db.$disconnect();
  }
});

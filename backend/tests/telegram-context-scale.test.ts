import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { test } from "node:test";
import bigInt from "big-integer";
import { Api, type TelegramClient } from "teleproto";
import type { StringSession } from "teleproto/sessions";
import type { AppConfigService } from "../src/config/app-config.service";
import { DatabaseService } from "../src/database/database.service";
import type { TelegramClientService } from "../src/telegram/telegram-client.service";
import { readContextPage, type ContextCursor } from "../src/telegram/telegram-context-page";
import { TelegramContextWorker } from "../src/telegram/telegram-context-worker";

test("two PostgreSQL workers catch up a long-idle chat among 320 accounts while another tenant is flood-limited", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 30_000,
}, async () => {
  const url = new URL(process.env.MCP_TEST_DATABASE_URL!);
  const admin = new DatabaseService({ datasourceUrl: url.href });
  // The workers claim globally. Isolate these queues from other tests running against the same database.
  const schema = "context_scale_" + randomUUID().replaceAll("-","");
  url.searchParams.set("schema",schema);
  const first = new DatabaseService({datasourceUrl:url.href});
  const second = new DatabaseService({datasourceUrl:url.href});
  const tenants = Array.from({length:320}, () => ({user:randomUUID(), session:randomUUID(), subject:randomUUID()}));
  const [flood,rare,neighbor] = tenants;
  const chat = "7654";
  const peer = new Api.PeerUser({userId:bigInt(chat)});
  const ids = Array.from({length:123}, (_,i) => 15_000 + 11*i);
  const checkpoints: number[] = [];
  const reads: string[] = [];
  const failures: unknown[] = [];
  let enteredFlood!: () => void, releaseFlood!: () => void;
  const floodStarted = new Promise<void>(resolve => { enteredFlood=resolve; });
  const resumeFlood = new Promise<void>(resolve => { releaseFlood=resolve; });
  const rpc = { async readBackgroundPage(cursor: ContextCursor, limit: number) {
    reads.push(cursor.user_id);
    if (cursor.user_id===flood.user) {
      enteredFlood();
      await resumeFlood;
      throw Object.assign(new Error("FLOOD_WAIT_180"),{seconds:180});
    }
    try {
      const tenant = cursor.user_id===rare.user ? rare : neighbor;
      assert.equal(cursor.user_id,tenant.user);
      assert.equal(cursor.session_id,tenant.session);
      assert.equal(cursor.chat_id,chat);
      const client = { async getMessages(_peer: unknown, options: { reverse: boolean; minId: number; limit: number }) {
        assert.equal(options.reverse,true);
        if (tenant===rare) checkpoints.push(options.minId);
        return (tenant===rare ? ids : [ids[0]]).filter(id=>id>options.minId).slice(0,options.limit)
          .map(id=>new Api.Message({id,peerId:peer,date:id,message:tenant.user}));
      } } as unknown as TelegramClient<StringSession>;
      return await readContextPage(client,cursor,limit);
    } catch (error) {
      failures.push(error);
      throw error;
    }
  } } as unknown as TelegramClientService;
  const settings = { telegramContextPageSize:16,telegramContextHeadMs:10_000, telegramContextRefreshMs:120_000,
    telegramContextPollMs:1000,telegramContextLeaseMs:20_000 } as AppConfigService;
  const a = new TelegramContextWorker(first,rpc,settings), b = new TelegramContextWorker(second,rpc,settings);
  let pending: Promise<boolean> | undefined;
  try {
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    for (const table of ["app_users","telegram_sessions","auth_identities","telegram_selected_chats","people_identities",
      "telegram_personal_invitation_cursors","telegram_context_accounts","telegram_context_cursors","telegram_context_messages","telegram_context_verifications"]) {
      await admin.$executeRawUnsafe(`CREATE TABLE "${schema}".${table} (LIKE ${table} INCLUDING ALL)`);
    }
    await first.appUser.createMany({data:tenants.map(t => ({ id:t.user, name:"fixture" }))});
    await first.authIdentity.createMany({data:tenants.map(t=>({userId:t.user,subject:t.subject,provider:"telegram",name:"fixture"}))});
    await first.telegramSession.createMany({data:tenants.map(t=>({id:t.session,tokenHash:randomBytes(32),sessionIv:Buffer.alloc(12),
      sessionCiphertext:Buffer.alloc(1),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:t.subject}}))});
    await first.telegramContextAccount.createMany({data:tenants.map(t=>({userId:t.user}))});
    const future = new Date(Date.now()+24*3600_000);
    await first.telegramContextCursor.createMany({data:tenants.map((t,index)=>({userId:t.user,sessionId:t.session,
      chatId:chat,highId:12,accessHash:"1001",nextAt:index<3 ? new Date(2000+index) : future}))});
    // After FloodWait this second chat stays due but its account must remain blocked.
    await first.telegramContextCursor.create({data:{userId:flood.user,sessionId:flood.session,chatId:"987",
      accessHash:"987",nextAt:new Date(2003)}});
    pending = a.runOnce();
    await Promise.race([floodStarted,pending.then(()=>assert.fail("first worker did not claim the flood fixture"))]);
    await b.runOnce();
    assert.deepEqual(reads,[flood.user,rare.user]);
    releaseFlood();
    await pending;
    for (let pass=0; pass<10; pass++) await Promise.all([a.runOnce(),b.runOnce()]);
    assert.deepEqual(failures,[]);
    assert.deepEqual(checkpoints,[12,...ids.filter((_,i)=>(i+1)%16===0)]);
    assert.equal(reads.filter(id=>id===flood.user).length,1);
    assert.equal(reads.filter(id=>id===neighbor.user).length,1);
    const messages = await second.telegramContextMessage.findMany({orderBy:{messageId:"asc"}});
    assert.deepEqual(messages.filter(m=>m.userId===rare.user).map(m=>m.messageId),ids);
    assert.equal(messages.length,ids.length+1);
    assert.ok(messages.every(m=>m.body===m.userId && m.chatId===chat));
    assert.equal(messages.find(m=>m.userId===neighbor.user)?.messageId,ids[0]);
    const flooded = await second.telegramContextAccount.findUniqueOrThrow({where:{userId:flood.user}});
    assert.ok(flooded.availableAt.getTime()>Date.now()+120_000);
    const [caughtUp] = await second.telegramContextCursor.findMany({where:{userId:rare.user}});
    assert.equal(caughtUp.highId,ids.at(-1));
    assert.ok(caughtUp.freshUntil && caughtUp.freshUntil.getTime()>Date.now());
  } finally {
    releaseFlood();
    await Promise.allSettled([pending,a.onModuleDestroy(),b.onModuleDestroy()]);
    await Promise.all([first.$disconnect(),second.$disconnect()]);
    await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await admin.$disconnect();
  }
});

import "reflect-metadata";
import { isolateTelegramWorkerDatabase } from "./telegram-worker-database";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import bigInt from "big-integer";
import { Api, type TelegramClient } from "teleproto";
import type { StringSession } from "teleproto/sessions";
import type { AppConfigService } from "../src/config/app-config.service";
import { DatabaseService } from "../src/database/database.service";
import { cachedMeetingHistory } from "../src/telegram/telegram-context-history";
import { readContextPage, type ContextCursor } from "../src/telegram/telegram-context-page";
import { TelegramContextWorker } from "../src/telegram/telegram-context-worker";
import type { TelegramClientService } from "../src/telegram/telegram-client.service";

const privatePeer = new Api.PeerUser({ userId: bigInt(4321) });
const message = (id: number, body: string) => new Api.Message({ id, peerId: privatePeer, message: body, date: id });
const cursor: ContextCursor = { user_id: randomUUID(), session_id: randomUUID(), chat_id: "4321", grant_id: randomUUID(),
  high_id: 10, before_id: null, read_older: false, failures: 0, access_hash: "10", dialog_offset: null };

test("dialog discovery resumes after a dateless last dialog without filtering out the next page", async () => {
  const target = new Api.InputPeerUser({ userId: privatePeer.userId, accessHash: bigInt(99) });
  const previous = new Api.InputPeerUser({ userId: bigInt(1), accessHash: bigInt(33) });
  const client = { async getDialogs(options: {offsetId?: number; offsetDate?: number; offsetPeer?: Api.InputPeerUser}) {
    if (options.offsetId === undefined) return [{isUser:true,inputEntity:previous,dialog:{topMessage:8}}];
    assert.equal(options.offsetId,8);
    assert.equal(options.offsetPeer?.userId.toString(),"1");
    assert.equal(options.offsetDate,undefined);
    return [{isUser:true,inputEntity:target,dialog:{topMessage:11},date:11}];
  }, async getMessages() { return [message(11,"Found")]; } } as unknown as TelegramClient<StringSession>;
  const search = { ...cursor, access_hash:null };
  const first = await readContextPage(client,search,1);
  assert.equal(first.dialogOffset?.date,0);
  const second = await readContextPage(client,{ ...search,dialog_offset:first.dialogOffset },1);
  assert.equal(second.accessHash,"99");
  assert.equal(second.messages[0].body,"Found");
});

test("business-bot messages stay in chat history without becoming personal portrait evidence", async () => {
  const bot = Object.assign(message(11,"A reply from automation"), {viaBusinessBotId:bigInt(99)});
  const client = {async getMessages() { return [bot,message(12,"My own reply")]; }} as unknown as TelegramClient<StringSession>;
  const page = await readContextPage(client,cursor,10);
  assert.deepEqual(page.messages.map(m => [m.id,m.portraitSourceVerified]),[[11,false],[12,true]]);
});

test("by-ID verification handles edits and deletions and rejects an incomplete Telegram reply", async () => {
  const check = [7,8];
  let audit: (Api.Message | undefined)[] = [message(7,"Changed"), undefined];
  const client = { async getMessages(_peer: unknown, params: {ids?: number[]; offsetId?:number}) {
    if (params.offsetId) return [message(params.offsetId-1,"Older")];
    if (params.ids) { assert.deepEqual(params.ids,check); return audit; }
    return [message(11,"New")];
  } } as unknown as TelegramClient<StringSession>;
  const page = await readContextPage(client, { ...cursor, reconcile_ids:check }, 10);
  assert.equal(page.freshHead,true);
  assert.deepEqual(page.deletedIds,[8]);
  assert.deepEqual(page.messages.map(m => [m.id,m.body]),[[11,"New"],[7,"Changed"]]);
  audit = [undefined];
  await assert.rejects(readContextPage(client, { ...cursor, reconcile_ids:check }, 10), /Incomplete/);
  assert.equal((await readContextPage(client,cursor,1)).freshHead,false);
  assert.equal((await readContextPage(client,{ ...cursor, read_older:true,before_id:5 },10)).freshHead,null);
});

const databaseUrl = isolateTelegramWorkerDatabase();

test("a worker updates and removes verified history and serves only a fresh meeting snapshot", {
  skip: !databaseUrl,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const user = randomUUID(), session = randomUUID(), subject = randomUUID(), person = randomUUID(), meeting = randomUUID();
  const chat = "4321";
  let fail = false;
  let archiveFlood = false;
  const telegram = { async readBackgroundPage(claim: ContextCursor, limit: number) {
    assert.equal(claim.user_id,user);
    if (archiveFlood) {
      assert.equal(claim.read_older,true);
      throw Object.assign(new Error("Telegram rate limit"),{seconds:30});
    }
    if (fail) {
      await db.$executeRaw`UPDATE telegram_context_accounts SET available_at=now()-interval '1 second'
        WHERE user_id=${user}::uuid`;
      throw new Error("network timeout");
    }
    assert.deepEqual(claim.reconcile_ids,[7,8]);
    const client = { async getMessages(_peer: unknown, params: {ids?: number[]}) {
      return params.ids ? [message(7,"Changed"),undefined] : [message(11,"Newest")];
    } } as unknown as TelegramClient<StringSession>;
    return readContextPage(client,claim,limit);
  } } as unknown as TelegramClientService;
  const worker = new TelegramContextWorker(db, telegram, {
    telegramContextPageSize:10, telegramContextHeadMs:10_000, telegramContextRefreshMs:60_000, telegramContextPollMs:1000, telegramContextLeaseMs:30_000,
  } as AppConfigService);
  try {
    await db.appUser.create({data:{id:user,name:"test"}});
    await db.authIdentity.create({data:{provider:"telegram",userId:user,subject,name:"test"}});
    await db.person.create({data:{id:person,userId:user,name:"fixture"}});
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.personIdentity.create({data:{userId:user,personId:person,provider:"telegram",externalId:chat}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    await db.meeting.create({data:{id:meeting,userId:user,title:"Context",type:"negotiation",goals:[{id:randomUUID(),text:"Check",status:"pending"}]}});
    const [grant] = await db.$queryRaw<{grant_id:string}[]>`UPDATE telegram_context_cursors
      SET high_id=10,access_hash='10',next_at='1900-01-01' WHERE user_id=${user}::uuid RETURNING grant_id`;
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body,verified_at)
      SELECT ${user}::uuid,${session}::uuid,${chat},id,now(),false,'Old','2000-01-01' FROM generate_series(7,8) id`;
    const cached = () => cachedMeetingHistory(db,user,meeting,session,chat,grant.grant_id);
    assert.equal(await cached(),undefined);
    await worker.runOnce();
    const result = await cached();
    assert.match(result!,/Changed/);
    assert.match(result!,/Newest/);
    assert.doesNotMatch(result!,/Old/);
    const stored = await db.$queryRaw<{message_id:number}[]>`SELECT message_id FROM telegram_context_messages
      WHERE user_id=${user}::uuid ORDER BY message_id`;
    assert.deepEqual(stored,[{message_id:7},{message_id:11}]);
    await db.$executeRaw`UPDATE telegram_context_cursors SET fresh_until=now()-interval '1 minute'
      WHERE user_id=${user}::uuid`;
    assert.equal(await cached(),undefined);
    await db.$executeRaw`UPDATE telegram_context_cursors SET next_at='1900-01-01', fresh_until=now()+interval '1 day'
      WHERE user_id=${user}::uuid`;
    await db.$executeRaw`UPDATE telegram_context_cursors SET read_older=true,before_id=6 WHERE user_id=${user}::uuid`;
    archiveFlood = true;
    await worker.runOnce();
    assert.match((await cached())!,/Newest/);
    await db.$executeRaw`UPDATE telegram_context_accounts SET available_at=now() WHERE user_id=${user}::uuid`;
    await db.$executeRaw`UPDATE telegram_context_cursors SET next_at=now(),read_older=false WHERE user_id=${user}::uuid`;
    archiveFlood = false;
    fail = true;
    await worker.runOnce();
    assert.equal(await cached(),undefined);
  } finally {
    await worker.onModuleDestroy();
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:user}});
    await db.$disconnect();
  }
});

test("a Business edit during an in-flight Telegram read stays queued until verified by ID", {
  skip: !databaseUrl,
}, async () => {
  const db = new DatabaseService({datasourceUrl:databaseUrl});
  const user=randomUUID(),session=randomUUID(),person=randomUUID(),subject=randomUUID(),chat="4321";
  let reads=0;
  const telegram={async readBackgroundPage(claim: ContextCursor, limit:number) {
    const client={async getMessages(_peer:unknown, query:{ids?:number[]}) {
      if (!query.ids) return [];
      assert.deepEqual(query.ids,[42]);
      if (reads===1) {
        // A newer edit arrives after MTProto has read the old value, before the cursor commits.
        await db.$transaction(async tx => {
          await tx.$executeRaw`UPDATE telegram_context_cursors SET webhook_generation=2,next_at=now()
            WHERE grant_id=${claim.grant_id}::uuid`;
          await tx.$executeRaw`UPDATE telegram_context_verifications SET generation=2 WHERE grant_id=${claim.grant_id}::uuid`;
        });
      }
      return [message(42,reads===1 ? "Old version" : "Latest edit")];
    }} as unknown as TelegramClient<StringSession>;
    reads++;
    return readContextPage(client,claim,limit);
  }} as unknown as TelegramClientService;
  const worker=new TelegramContextWorker(db,telegram,{
    telegramContextPageSize:10,telegramContextHeadMs:10_000,telegramContextRefreshMs:300_000,
    telegramContextPollMs:1000,telegramContextLeaseMs:30_000,
  } as AppConfigService);
  try {
    await db.appUser.create({data:{id:user,name:"test"}});
    await db.authIdentity.create({data:{provider:"telegram",userId:user,subject,name:"test"}});
    await db.person.create({data:{id:person,userId:user,name:"test"}});
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.personIdentity.create({data:{userId:user,personId:person,provider:"telegram",externalId:chat}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    const [grant]=await db.$queryRaw<{grant_id:string}[]>`UPDATE telegram_context_cursors SET high_id=100,access_hash='10',
      webhook_generation=1,last_webhook_at=now() WHERE user_id=${user}::uuid RETURNING grant_id`;
    await db.$executeRaw`INSERT INTO telegram_context_verifications VALUES (${grant.grant_id}::uuid,42,1)`;
    assert.equal(await worker.runOnce(),true);
    assert.deepEqual(await db.$queryRaw`SELECT generation FROM telegram_context_verifications WHERE grant_id=${grant.grant_id}::uuid`,[{generation:2n}]);
    assert.equal(await worker.runOnce(),true);
    assert.deepEqual(await db.$queryRaw`SELECT body FROM telegram_context_messages WHERE user_id=${user}::uuid`,[{body:"Latest edit"}]);
    assert.deepEqual(await db.$queryRaw`SELECT 1 FROM telegram_context_verifications WHERE grant_id=${grant.grant_id}::uuid`,[]);
    const cursor=await db.telegramContextCursor.findFirstOrThrow({where:{userId:user}});
    assert.ok(cursor.nextAt.getTime()>Date.now()+290_000);
    await db.$executeRaw`UPDATE telegram_context_cursors SET last_webhook_at=NULL,next_at=now() WHERE grant_id=${grant.grant_id}::uuid`;
    await worker.runOnce();
    const fallback=await db.telegramContextCursor.findFirstOrThrow({where:{userId:user}});
    assert.ok(fallback.nextAt.getTime()<=Date.now()+11_000 && fallback.nextAt.getTime()>Date.now()+8_000);
  } finally {
    await worker.onModuleDestroy();
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:user}});
    await db.$disconnect();
  }
});

test("short history pages keep the archive cursor until Telegram confirms the beginning", async () => {
  const offsets: (number | undefined)[] = [];
  const client = { async getMessages(_peer: unknown, query: {offsetId?: number; reverse?: boolean}) {
    if (query.reverse) return [];
    offsets.push(query.offsetId);
    if (query.offsetId === undefined) return [message(15,"Newest"),message(14,"Second")];
    if (query.offsetId === 14) return [message(9,"Older")];
    if (query.offsetId === 9) return [message(3,"Oldest")];
    assert.equal(query.offsetId,3);
    return [];
  } } as unknown as TelegramClient<StringSession>;
  let scan: ContextCursor = {...cursor,high_id:0};
  const imported: number[] = [];
  for (let pageNumber=0; pageNumber<8; pageNumber++) {
    const page = await readContextPage(client,scan,10);
    imported.push(...page.messages.map(row => row.id));
    scan = {...scan,high_id:page.highId,before_id:page.beforeId,read_older:page.readOlder};
    if (!page.backlog) break;
  }
  assert.deepEqual(imported,[15,14,9,3]);
  assert.deepEqual(offsets,[undefined,14,9,3]);
  assert.equal(scan.before_id,null);
});

test("live arrivals are read during archive catch-up and immediately after the last archive page", async () => {
  const calls: string[] = [];
  const client = { async getMessages(_peer: unknown, query: {offsetId?: number; minId?: number}) {
    if (query.offsetId !== undefined) {
      calls.push("older");
      return query.offsetId === 14 ? [message(5,"Archived")] : [];
    }
    if (query.minId !== undefined) {
      calls.push("new");
      const next = query.minId === 15 ? 16 : 17;
      return [message(next,"Incoming")];
    }
    calls.push("initial");
    return [message(15,"Newest"),message(14,"Second")];
  } } as unknown as TelegramClient<StringSession>;
  let scan: ContextCursor = {...cursor,high_id:0};
  const ids: number[] = [];
  do {
    const page = await readContextPage(client,scan,10);
    ids.push(...page.messages.map(m => m.id));
    scan = {...scan,high_id:page.highId,before_id:page.beforeId,read_older:page.readOlder};
    if (!page.backlog) break;
    assert.ok(calls.length < 6);
  } while (true);
  assert.deepEqual(calls,["initial","older","new","older","new"]);
  assert.deepEqual(ids,[15,14,5,16,17]);
  assert.equal(scan.before_id,null);
  assert.equal(scan.high_id,17);
});

test("a free worker slot drains another due page while a second account is slow", async t => {
  const worker = new TelegramContextWorker({} as DatabaseService, {contextSyncConfigured:true} as TelegramClientService, {
    telegramContextPollMs:60_000,telegramContextConcurrency:2,
  } as AppConfigService);
  let release!: () => void;
  const blocked = new Promise<void>(resolve => {release=resolve;});
  let drained!: () => void;
  const finished = new Promise<void>(resolve => {drained=resolve;});
  let calls = 0;
  t.mock.method(worker,"runOnce",async () => {
    if (++calls === 1) {await blocked; return false;}
    if (calls === 2) return true;
    drained();
    return false;
  });
  let timer: NodeJS.Timeout | undefined;
  try {
    worker.onApplicationBootstrap();
    await Promise.race([finished,new Promise((_,reject) => {
      timer=setTimeout(() => reject(new Error("Free slot waited for next poll")),300);
    })]);
    assert.equal(calls,3);
  } finally {
    clearTimeout(timer);
    release();
    await worker.onModuleDestroy();
  }
});

test("a nonempty historical page must advance before acknowledging the archive cursor", async () => {
  const client = {getMessages:async () => [message(14,"Repeated boundary")]} as unknown as TelegramClient<StringSession>;
  await assert.rejects(readContextPage(client,{...cursor,before_id:14,read_older:true},10),/advance/);
});

test("reply references are restricted to earlier messages in the same private dialogue", async () => {
  const headers = [
    new Api.MessageReplyHeader({ replyToMsgId: 1 }),
    new Api.MessageReplyHeader({ replyToMsgId: 2, replyToPeerId: privatePeer }),
    new Api.MessageReplyHeader({ replyToMsgId: 3, replyToPeerId: new Api.PeerUser({ userId: bigInt(7777) }) }),
    new Api.MessageReplyHeader({ replyToMsgId: 4, replyToScheduled: true }),
  ];
  const client = { getMessages: async () => headers.map((replyTo, i) =>
    Object.assign(message(11+i,"Yes"),{replyTo})) } as unknown as TelegramClient<StringSession>;
  assert.deepEqual((await readContextPage(client,cursor,10)).messages.map(row => row.actionReplyToId),[1,2,undefined,undefined]);
});

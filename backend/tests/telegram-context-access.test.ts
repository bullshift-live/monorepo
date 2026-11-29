import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { DatabaseService } from "../src/database/database.service";
import { TelegramSessionStore } from "../src/telegram/telegram-session.store";
import { TelegramMeetingService } from "../src/telegram/telegram-meeting.service";
import { TelegramClient } from "teleproto";
import type { ContextCursor } from "../src/telegram/telegram-context-page";
import { TelegramClientService } from "../src/telegram/telegram-client.service";
import { AppConfigService } from "../src/config/app-config.service";

const url = process.env.MCP_TEST_DATABASE_URL;
test("interactive and background connections serialize across replicas; stale release cannot unlock the new holder", {
  skip: !url,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: url });
  const first = new TelegramSessionStore(db), second = new TelegramSessionStore(db);
  const id = randomUUID();
  try {
    await db.telegramSession.create({ data: { id, tokenHash: randomBytes(32), sessionCiphertext: Buffer.alloc(1),
      sessionIv: Buffer.alloc(12), sessionAuthTag: Buffer.alloc(16), telegramUser: {id: "124"} } });
    const token = await first.claimConnection(id);
    let acquired = false;
    const waiting = second.claimConnection(id).then(next => { acquired = true; return next; });
    await delay(200);
    assert.equal(acquired, false);
    await first.releaseConnection(id, token);
    const next = await waiting;
    await first.releaseConnection(id, token);
    const [row] = await db.$queryRaw<{connection_token: string}[]>`SELECT connection_token FROM telegram_sessions WHERE id=${id}::uuid`;
    assert.equal(row.connection_token, next);
    await second.releaseConnection(id, next, 1);
    const replyLease = await first.claimConnection(id, 3000);
    await first.releaseConnection(id, replyLease);
  } finally {
    await db.telegramSession.deleteMany({where:{id}});
    await db.$disconnect();
  }
});

test("Telegram FloodWait from a background history read blocks other readers of the same login across replicas", {
  skip: !url,
}, async t => {
  const db = new DatabaseService({datasourceUrl:url});
  const session = randomUUID();
  const store = new TelegramSessionStore(db);
  const other = new TelegramSessionStore(db);
  try {
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:"124"}}});
    t.mock.method(store, "isConfigured", () => true);
    t.mock.method(store, "getById", async () => ({sessionId:session,telegramSession:"",user:{id:"124"}}));
    t.mock.method(store, "isContextGrantActive", async () => true);
    t.mock.method(TelegramClient.prototype, "connect", async () => true);
    t.mock.method(TelegramClient.prototype, "destroy", async () => {});
    t.mock.method(TelegramClient.prototype, "getDialogs", async () => { throw Object.assign(Error("FLOOD_WAIT_30"),{seconds:30}); });
    const service = new TelegramClientService(store);
    Object.assign(service,{apiId:123,apiHash:"fixture"});
    const cursor: ContextCursor = {user_id:randomUUID(),session_id:session,chat_id:"4321",grant_id:randomUUID(),
      high_id:0,before_id:null,read_older:false,failures:0,access_hash:null,dialog_offset:null};
    await assert.rejects(service.readBackgroundPage(cursor,10,new AbortController().signal), /FLOOD_WAIT/);
    assert.equal(await other.hasConnection(session),false);
    await assert.rejects(other.claimConnection(session), (error: {seconds?:number}) =>
      typeof error.seconds === "number" && error.seconds >= 29 && error.seconds <= 30);
    await db.$executeRaw`UPDATE telegram_sessions SET connection_expires_at=clock_timestamp() WHERE id=${session}::uuid`;
    const token = await other.claimConnection(session);
    await other.releaseConnection(session,token);
  } finally {
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.$disconnect();
  }
});

test("meeting preparation reads a permitted older topical message; changing a grant invalidates cached history", {
  skip: !url,
}, async t => {
  const db = new DatabaseService({ datasourceUrl: url });
  const user = randomUUID(), person = randomUUID(), meeting = randomUUID(), session = randomUUID(), subject = randomUUID();
  const store = new TelegramSessionStore(db);
  const service = new TelegramMeetingService(db, {readContactHistory() {throw Error("cache expected");}} as unknown as TelegramClientService, new AppConfigService());
  try {
    await db.appUser.create({data:{id:user,name:"fixture"}});
    await db.person.create({data:{id:person,userId:user,name:"Алиса"}});
    await db.authIdentity.create({data:{provider:"telegram",userId:user,subject,name:"fixture"}});
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.meeting.create({data:{id:meeting,userId:user,personId:person,title:"Астра",type:"negotiation",
      goals:[{id:randomUUID(),text:"Смета",status:"pending"}]}});
    await db.personIdentity.create({data:{userId:user,personId:person,provider:"telegram",externalId:"111"}});
    await store.setSelectedChatIds(session, ["111","222"]);
    const [grant] = await db.$queryRaw<{grant_id:string}[]>`SELECT grant_id FROM telegram_context_cursors
      WHERE user_id=${user}::uuid AND session_id=${session}::uuid`;
    assert.ok(await store.isContextGrantActive(user,session,"111",grant.grant_id));
    // Drive both public entry points with real store locks and an instrumented MTProto socket.
    t.mock.method(store, "isConfigured", () => true);
    t.mock.method(store, "getById", async () => ({ sessionId: session, telegramSession: "", user: {id:subject} }));
    let sockets = 0, peak = 0;
    t.mock.method(TelegramClient.prototype, "connect", async () => { peak = Math.max(peak, ++sockets); return true; });
    t.mock.method(TelegramClient.prototype, "destroy", async () => { sockets--; });
    t.mock.method(TelegramClient.prototype, "getContacts", async () => { await delay(180); return []; });
    t.mock.method(TelegramClient.prototype, "getDialogs", async () => []);
    const frontend = new TelegramClientService(store), worker = new TelegramClientService(store);
    for (const transport of [frontend,worker]) Object.assign(transport,{apiId:123,apiHash:"fixture"});
    const [cursor] = await db.$queryRaw<ContextCursor[]>`SELECT * FROM telegram_context_cursors
      WHERE user_id=${user}::uuid AND session_id=${session}::uuid AND chat_id='111'`;
    await Promise.all([frontend.listPersonalContacts(session),
      worker.readBackgroundPage(cursor,20,AbortSignal.timeout(5000))]);
    assert.equal(peak,1);
    assert.equal(sockets,0);

    assert.ok(!await store.isContextGrantActive(user,session,"222",grant.grant_id));
    assert.ok(!await store.isContextGrantActive(randomUUID(),session,"111",grant.grant_id));
    await db.$executeRaw`UPDATE telegram_context_cursors SET checked=true,fresh_until=now()+interval '1 hour'
      WHERE user_id=${user}::uuid`;
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body)
      SELECT ${user}::uuid,${session}::uuid,'111',n,now(),false,
        CASE WHEN n=1 THEN 'Астра — 450 тысяч' ELSE 'Реплика '||n::text END FROM generate_series(1,80) n`;
    assert.deepEqual(await service.importHistory(user,session,meeting,[person]),{imported:1});
    const note = await db.meetingMaterial.findFirstOrThrow({where:{meetingId:meeting}});
    assert.equal(note.telegramGrantId,grant.grant_id);
    assert.match(note.content ?? "", /Астра — 450 тысяч/);
    await store.setSelectedChatIds(session, ["111"]);
    assert.ok(await store.isContextGrantActive(user,session,"111",grant.grant_id));
    await db.meetingBriefing.create({data:{id:randomUUID(),meetingId:meeting,status:"processing"}});
    await store.setSelectedChatIds(session, []);
    assert.equal(await db.meetingBriefing.count({where:{meetingId:meeting}}),0);
    await store.setSelectedChatIds(session, ["111"]);
    assert.ok(!await store.isContextGrantActive(user,session,"111",grant.grant_id));
    const [messages] = await db.$queryRaw<{count:number}[]>`SELECT count(*)::int AS count FROM telegram_context_messages WHERE user_id=${user}::uuid`;
    assert.equal(messages.count,0);
    assert.equal((await db.meetingMaterial.findUniqueOrThrow({where:{id:note.id}})).telegramGrantId,null);
  } finally {
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:user}});
    await db.$disconnect();
  }
});

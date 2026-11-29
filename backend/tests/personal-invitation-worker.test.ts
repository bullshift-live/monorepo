import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseService } from "../src/database/database.service";
import { TelegramSessionStore } from "../src/telegram/telegram-session.store";
import { AuthService } from "../src/auth/auth.service";
import { SelectedChatInvitationWorker } from "../src/telegram/selected-chat-invitation.worker";
import type { TelegramClientService } from "../src/telegram/telegram-client.service";
import { MeetingSuggestionsService } from "../src/meetings/meeting-suggestions.service";
import { lockBusinessOwner } from "../src/telegram/business-dialogue";

import { isolateTelegramWorkerDatabase } from "./telegram-worker-database";

const invitationTestUrl = isolateTelegramWorkerDatabase();

test("selected personal chat produces suggestions across retries without a Telegram Business connection", {skip:!process.env.MCP_TEST_DATABASE_URL}, async () => {
  const db = new DatabaseService({ datasourceUrl:invitationTestUrl });
  const user = randomUUID(), subject = randomUUID(), business = randomUUID();
  const store = new TelegramSessionStore(db,new AuthService(db));
  const key = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
  process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = Buffer.alloc(32,7).toString("base64");
  await store.onModuleInit();
  try {
    await db.appUser.create({ data:{ id:user,name:"Owner" } });
    const { sessionId } = await store.create("session",{id:subject},user);
    const personal = { ownerId:user, dialogs:[{id:"42",title:"Alice",highId:100,peer:{kind:"user" as const,id:"42",hash:"1"}}] };
    await store.setSelectedChatIds(sessionId,["42"],[],personal);
    let remove = false;
    let offline = true;
    let cooldown = false;
    const transport = { async readInvitations(id:string, chat:string, grant:string, _peer:unknown, after:number) {
      assert.equal(id,sessionId);
      assert.equal(chat,"42");
      assert.ok(await store.isInvitationGrantActive(id,chat,grant));
      if (cooldown) throw Object.assign(Error("Telegram cooldown"),{seconds:12});
      if (offline) throw Error("Temporary provider outage");
      assert.equal(after,100);
      if (remove) await store.setSelectedChatIds(sessionId,[],["42"],{ownerId:user, dialogs:[]});
      const date = Math.ceil(Date.now()/1000);
      return {highId:104,backlog:false,messages:[
        {id:100,date,text:"Meeting tomorrow before the cursor"},
        {id:101,date:date-86400,text:"Meeting scheduled yesterday"},
        {id:102,date,text:"Can we meet tomorrow?"},
        {id:103,date,text:"Thanks!"},
        {id:104,date,text:"Schedule a call next week"},
      ].map(message=>({...message,speaker:"contact"}))};
    }} as unknown as TelegramClientService;
    const worker = new SelectedChatInvitationWorker(db,transport,{enabled:false,contextMessages:8,contextMinutes:30} as never);
    const suggestions = new MeetingSuggestionsService(db,store,{} as never,{} as never);
    const list = async () => (await suggestions.list(user)).suggestions as {id:string;title:string}[];
    const rewind = () => db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET next_at=now(),high_id=100 WHERE session_id=${sessionId}::uuid`;
    assert.equal(await worker.runOnce(),true);
    assert.equal((await list()).length,0);
    await db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET next_at=now(),failures=20 WHERE session_id=${sessionId}::uuid`;
    cooldown = true;
    await worker.runOnce();
    const [scheduled] = await db.$queryRaw<{wait:number}[]>`SELECT ceil(extract(epoch FROM next_at-now()))::int AS wait
      FROM telegram_personal_invitation_cursors WHERE session_id=${sessionId}::uuid`;
    assert.ok(scheduled.wait>0 && scheduled.wait<=12);
    cooldown = false;
    offline = false;
    await rewind();
    await worker.runOnce();
    const items = await list();
    assert.deepEqual(items.map(item=>item.title).sort(),["Can we meet tomorrow?","Schedule a call next week"]);
    await suggestions.accept(user,items[0].id);
    await suggestions.dismiss(user,items[1].id);
    await rewind();
    await worker.runOnce();
    assert.deepEqual(await list(),[]);
    assert.equal(await db.meetingSuggestion.count({where:{userId:user}}),2);
    await db.telegramBusinessConnection.create({data:{id:business,telegramSubject:subject,enabled:true,revision:0}});
    assert.equal((await db.$transaction(tx=>lockBusinessOwner(tx,business,"42")))?.user_id,user,
      "Business retains authority to update its own suggestions");
    remove = true;
    await rewind();
    await worker.runOnce();
    assert.equal(await worker.runOnce(),false);
    assert.equal(await db.meeting.count({where:{userId:user}}),1);
  } finally {
    await db.appUser.deleteMany({where:{id:user}});
    await db.telegramBusinessConnection.deleteMany({where:{telegramSubject:subject}});
    await store.onModuleDestroy();
    await db.$disconnect();
    if (key === undefined) delete process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
    else process.env.TELEGRAM_SESSION_ENCRYPTION_KEY=key;
  }
});

test("personal polling uses the selected peer and includes owner replies and excludes forwarded and foreign messages", async () => {
  const { Api } = await import("teleproto");
  const bigInt = (await import("big-integer")).default;
  const { TelegramClientService } = await import("../src/telegram/telegram-client.service");
  let active = true;
  const store = { isInvitationGrantActive: async () => active } as unknown as TelegramSessionStore;
  const telegram = new TelegramClientService(store);
  const rows = [1,2,3,4].map(id => new Api.Message({
    id, peerId:new Api.PeerUser({userId:bigInt(id === 4 ? 66 : 42)}), message:"Meeting tomorrow", date:123,
    out:id===2, fwdFrom:id===3 ? new Api.MessageFwdHeader({date:123}) : undefined,
  }));
  let reads = 0;
  Object.assign(telegram, { authorizedSession: async () => ({client:{
    async getMessages(peer:InstanceType<typeof Api.InputPeerUser>, options:object) {
      assert.equal(peer.userId.toString(),"42");
      assert.deepEqual(options,{reverse:true,minId:0,limit:50});
      reads++;
      return rows;
    },
  }}) });
  const peer = { kind:"user" as const,id:"42",hash:"5" };
  const page = await telegram.readInvitations("session","42","grant",peer,0);
  assert.deepEqual(page.messages.map(message=>[message.id,message.speaker]),[[1,"contact"],[2,"owner"]]);
  assert.equal(page.highId,4);
  active=false;
  await assert.rejects(telegram.readInvitations("session","42","grant",peer,4));
  assert.equal(reads,1);
});

test("a group counterproposal survives worker replacement and inference retries under the same chat grant", {
  skip:!process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:invitationTestUrl});
  const user = randomUUID(), subject = randomUUID(), chat = "-42";
  const store = new TelegramSessionStore(db,new AuthService(db));
  const key = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
  process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = Buffer.alloc(32,8).toString("base64");
  await store.onModuleInit();
  try {
    await db.appUser.create({data:{id:user,name:"Owner"}});
    const {sessionId} = await store.create("session",{id:subject},user);
    await store.setSelectedChatIds(sessionId,[chat],[],{ownerId:user,dialogs:[
      {id:chat,title:"Group",highId:10,peer:{kind:"chat",id:"42"}},
    ]});
    const next = () => db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET next_at=now() WHERE session_id=${sessionId}::uuid`;
    const date = Math.ceil(Date.now()/1000);
    const turns = [
      {id:11,date,text:"Давайте обсудим завтра?",speaker:"owner"},
      {id:12,date,text:"",voiceDocumentId:"432",speaker:"contact",senderId:"2"},
      {id:13,date,text:"",voiceDocumentId:"444",speaker:"owner"},
      {id:14,date,text:"Позже напишу",speaker:"owner"},
    ];
    let reads = 0, transcriptions = 0;
    const transport = { async transcribeInvitationVoice(_scope:unknown,turn:{id:number}) {
      transcriptions++;
      if (turn.id === 13) {
        await db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET dialogue_expires_at=now()-interval '1 second'
          WHERE session_id=${sessionId}::uuid`;
        return "Хорошо";
      }
      return "Мне удобно в 17.30";
    }, async readInvitations(_s:string,_c:string,_g:string,_p:unknown,after:number) {
      const turn = turns.find(m=>m.id>after)!;
      reads++;
      return {highId:turn.id,backlog:false,messages:[{...turn,notifyGroup:true,senderName:"Group member"}]};
    }} as unknown as TelegramClientService;
    let fail = true, revoke = false;
    const windows: number[][] = [];
    const model = {enabled:true,contextMinutes:30,contextMessages:3, async classify(
      messages: typeof turns,trigger:number,_zone: string|null,group:boolean) {
      assert.equal(group,true);
      windows.push(messages.map(m=>m.id));
      if (trigger === 12) assert.equal(messages[1].text,"Мне удобно в 17.30");
      if (trigger === 12 && fail) {fail = false;return null;}
      if (revoke) await store.setSelectedChatIds(sessionId,[],[chat],{ownerId:user,dialogs:[]});
      return trigger !== 12 ? {action:"none",anchorId:null,title:""} : {
        action:"suggest",anchorId:11,title:"Созвон",scheduledAt:new Date("2027-04-08T14:30:00Z"),evidenceIds:[11,12],
      };
    }};
    const poll = async () => {
      await next();
      return new SelectedChatInvitationWorker(db,transport,model as never).runOnce();
    };
    await poll();
    await poll();
    assert.equal(await db.meetingSuggestion.count({where:{userId:user}}),0);
    await poll();
    const suggestion = await db.meetingSuggestion.findFirstOrThrow({where:{userId:user}});
    const notes=await db.$queryRaw<{body:string;sender_id:string}[]>`SELECT body,sender_id FROM telegram_active_group_notification_messages
      WHERE user_id=${user}::uuid AND NOT outgoing`;
    assert.deepEqual(notes,[{body:"Мне удобно в 17.30",sender_id:"2"}]);
    assert.equal(suggestion.messageId,11n);
    assert.equal(suggestion.proposedScheduledAt?.toISOString(),"2027-04-08T14:30:00.000Z");
    assert.equal(transcriptions,1,"classifier retry reuses the voice transcript");
    await poll();
    assert.deepEqual(windows.at(-1),[13],"dialogue expiring during STT must not reach the classifier");
    const [persisted] = await db.$queryRaw<{dialogue:{id:number}[]}[]>`SELECT dialogue FROM telegram_personal_invitation_cursors
      WHERE session_id=${sessionId}::uuid`;
    assert.deepEqual(persisted.dialogue.map(m=>m.id),[13]);
    revoke = true;
    await poll();
    assert.equal(await poll(),false);
    assert.deepEqual(windows,[[11],[11,12],[11,12],[13],[13,14]]);
    assert.equal(reads,5);
    assert.equal(transcriptions,2);
    assert.equal(await db.meetingSuggestion.findUnique({where:{id:suggestion.id}}),null);
    await store.setSelectedChatIds(sessionId,[chat],[],{ownerId:user,dialogs:[
      {id:chat,title:"Group",highId:13,peer:{kind:"chat",id:"42"}},
    ]});
    assert.equal(await db.meetingSuggestion.count({where:{userId:user}}),0);
    const [renewed] = await db.$queryRaw<{grant_id:string}[]>`SELECT grant_id FROM telegram_personal_invitation_cursors
      WHERE session_id=${sessionId}::uuid AND chat_id=${chat}`;
    assert.notEqual(suggestion.connectionId,"personal:" + renewed.grant_id);
  } finally {
    await db.appUser.deleteMany({where:{id:user}});
    await db.telegramBusinessConnection.deleteMany({where:{telegramSubject:subject}});
    await store.onModuleDestroy();
    await db.$disconnect();
    if (key === undefined) delete process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
    else process.env.TELEGRAM_SESSION_ENCRYPTION_KEY=key;
  }
});

test("reader ownership is fixed at selection and transferred if the mapped context grant disappears", {
  skip:!process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:invitationTestUrl});
  const user = randomUUID(), subject = randomUUID();
  const store = new TelegramSessionStore(db,new AuthService(db));
  const key = process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
  process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = Buffer.alloc(32,9).toString("base64");
  await store.onModuleInit();
  try {
    await db.appUser.create({data:{id:user,name:"Owner"}});
    const {sessionId} = await store.create("session",{id:subject},user);
    const link = async (id:string) => {
      const person = await db.person.create({data:{id:randomUUID(),name:id,userId:user}});
      return db.personIdentity.create({data:{externalId:id,provider:"telegram",personId:person.id,userId:user}});
    };
    const dialogs = ["42","43"].map(id=>({id,title:id,highId:5,peer:{kind:"user" as const,id,hash:"1"}}));
    await link("42");
    await store.setSelectedChatIds(sessionId,["42","43"],[],{ownerId:user,dialogs});
    const ownership = async () => db.$queryRaw<{chat_id:string;owns_invitations:boolean;high_id:number}[]>`
      SELECT chat_id,owns_invitations,high_id FROM telegram_personal_invitation_cursors WHERE session_id=${sessionId}::uuid ORDER BY chat_id`;
    const initial = [{chat_id:"42",owns_invitations:false,high_id:5},{chat_id:"43",owns_invitations:true,high_id:5}];
    assert.deepEqual(await ownership(),initial);
    // The mapped LLM reader is off in rules mode. The legacy worker still handles
    // the selected chat and the grant must be rechecked before contacting Telegram.
    const seen: string[] = [];
    const transport = {async readInvitations(id:string,chat:string,grant:string,_peer:unknown,after:number,mode:"rules"|"llm") {
      assert.equal(mode,"rules");
      assert.ok(await store.isInvitationGrantActive(id,chat,grant,mode));
      seen.push(chat);
      return {highId:after+1,backlog:false,messages:[{id:after+1,date:Math.ceil(Date.now()/1000),
        speaker:"contact",text:"Can we meet tomorrow?"}]};
    }} as unknown as TelegramClientService;
    await db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET next_at=now()+interval '1 hour'
      WHERE session_id=${sessionId}::uuid AND chat_id='43'`;
    const rules = new SelectedChatInvitationWorker(db,transport,{enabled:false,contextMessages:8,contextMinutes:30} as never);
    assert.equal(await rules.runOnce(),true);
    assert.deepEqual(seen,["42"]);
    assert.equal(await db.meetingSuggestion.count({where:{userId:user,chatId:"42",status:"pending"}}),1);
    initial[0].high_id = 6;
    await link("43");
    await store.setSelectedChatIds(sessionId,["42","43"],["42","43"],{ownerId:user,dialogs});
    assert.deepEqual(await ownership(),initial);
    await db.$executeRaw`UPDATE telegram_context_cursors SET high_id=27 WHERE session_id=${sessionId}::uuid AND chat_id='42'`;
    await db.personIdentity.deleteMany({where:{userId:user,externalId:"42"}});
    assert.deepEqual(await ownership(),[{chat_id:"42",owns_invitations:true,high_id:27},initial[1]]);
  } finally {
    await db.appUser.deleteMany({where:{id:user}});
    await db.telegramBusinessConnection.deleteMany({where:{telegramSubject:subject}});
    await store.onModuleDestroy();
    await db.$disconnect();
    if (key === undefined) delete process.env.TELEGRAM_SESSION_ENCRYPTION_KEY;
    else process.env.TELEGRAM_SESSION_ENCRYPTION_KEY=key;
  }
});

test("MTProto invitation readers retain genuine voice replies, restricted to the active grant timeline", async () => {
  const { Api } = await import("teleproto");
  const { readContextPage } = await import("../src/telegram/telegram-context-page");
  const bigInt = (await import("big-integer")).default;
  const { TelegramClientService } = await import("../src/telegram/telegram-client.service");
  const peer = new Api.PeerUser({ userId:bigInt(42) });
  const voice = (id:number, seconds:number, forwarded = false, ttlSeconds?:number) => new Api.Message({
    id, peerId:peer, date:id, message:"",
    fwdFrom:forwarded ? new Api.MessageFwdHeader({ date:id }) : undefined,
    media:new Api.MessageMediaDocument({ttlSeconds,document:new Api.Document({id:bigInt(90+id), accessHash:bigInt(1),
      date:id, fileReference:Buffer.alloc(0), dcId:1, mimeType:"audio/ogg", size:bigInt(100),
      attributes:[new Api.DocumentAttributeAudio({voice:true,duration:seconds})]})}),
  });
  const protectedVoice = voice(7,4);
  protectedVoice.noforwards = true;
  const turns = [voice(1,3),new Api.Message({id:2,peerId:peer,out:true,date:2,message:"Созвонимся через 15 минут?"}),
    voice(3,0),voice(4,4,true),voice(5,300),voice(6,2,false,60),protectedVoice];
  const client = {getMessages:async () => turns};
  const service = new TelegramClientService({isInvitationGrantActive:async () => true} as never);
  Object.assign(service,{authorizedSession:async()=>({client})});
  const page = await service.readInvitations("s","42","g",{kind:"user",id:"42",hash:"0"},1);
  assert.deepEqual(page.messages.filter(m=>m.id>1).map(m=>[m.id,m.speaker,m.voiceDocumentId]),
    [[2,"owner",undefined],[3,"contact","93"]]);
  const rules = await service.readInvitations("s","42","g",{kind:"user",id:"42",hash:"0"},1,"rules");
  assert.deepEqual(rules.messages.map(m=>m.id),[2]);
  const cursor = {user_id:"u",session_id:"s",chat_id:"42",grant_id:"g",access_hash:"0", high_id:0,
    before_id:null,read_older:false,failures:0,dialog_offset:null,invitation_since:new Date(2000)};
  const mapped = await readContextPage(client as never,cursor,50);
  assert.deepEqual(mapped.messages.map(m=>[m.id,m.body,m.voiceDocumentId]),
    [[2,"Созвонимся через 15 минут?",undefined],[3,"","93"]]);
});

test("voice transcription verifies the selected message and rechecks access between download and STT", async () => {
  const { Api } = await import("teleproto");
  const bigInt = (await import("big-integer")).default;
  const { TelegramClientService } = await import("../src/telegram/telegram-client.service");
  let active = true, revokeDuringDownload = false, downloads = 0, calls = 0;
  const telegram = new TelegramClientService({isInvitationGrantActive:async () => active} as never,{
    async transcribe(bytes:Buffer) { calls++; assert.equal(bytes.toString(),"abc"); return "готов"; }
  } as never);
  const message = new Api.Message({id:4,peerId:new Api.PeerUser({userId:bigInt(42)}),date:4,message:"",
    media:new Api.MessageMediaDocument({document:new Api.Document({id:bigInt(94),accessHash:bigInt(1),
      fileReference:Buffer.alloc(0),dcId:1,date:4,mimeType:"audio/ogg",size:bigInt(3),
      attributes:[new Api.DocumentAttributeAudio({voice:true,duration:4})]})}),
  });
  const client = {getMessages:async () => [message], async *iterDownload() {
    downloads++;
    if (revokeDuringDownload) active=false;
    yield Buffer.from("abc");
  }};
  Object.assign(telegram,{authorizedSession:async()=>({client})});
  const scope = {sessionId:"session",chatId:"42",grantId:"grant",peer:{kind:"user" as const,id:"42",hash:"0"}};
  const turn = {id:4,date:4,voiceDocumentId:"94",speaker:"contact" as const};
  await assert.rejects(telegram.transcribeInvitationVoice(scope,{...turn,voiceDocumentId:"93"}),/message changed/);
  message.message = "Готов";
  await assert.rejects(telegram.transcribeInvitationVoice(scope,turn),/message changed/);
  message.message = "";
  assert.equal(downloads,0);
  assert.equal(await telegram.transcribeInvitationVoice(scope,turn),"готов");
  revokeDuringDownload=true;
  await assert.rejects(telegram.transcribeInvitationVoice(scope,turn),/revoked/);
  assert.equal(calls,1);
});

import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import bigInt from "big-integer";
import { Api, type TelegramClient } from "teleproto";
import type { StringSession } from "teleproto/sessions";
import { DatabaseService } from "../src/database/database.service";
import type { AppConfigService } from "../src/config/app-config.service";
import { PersonalInvitationWorker } from "../src/telegram/personal-invitation.worker";
import { readContextPage } from "../src/telegram/telegram-context-page";
import type { InvitationMessage, TelegramInvitationClassifier } from "../src/telegram/telegram-invitation-classifier";

import { isolateTelegramWorkerDatabase } from "./telegram-worker-database";

const invitationTestUrl = isolateTelegramWorkerDatabase();

test("direct conversation includes the owner's replies and excludes forwarded and bot-authored text from classification", async () => {
  const peer = new Api.PeerUser({userId:bigInt(42)});
  const rows = [1,2,3,4].map(id => new Api.Message({id,peerId:peer,date:id,message:"Реплика",
    out:id===2, fwdFrom:id===3 ? new Api.MessageFwdHeader({date:3}) : undefined, viaBotId:id===4 ? bigInt(55) : undefined}));
  const client = {getMessages:async () => rows} as unknown as TelegramClient<StringSession>;
  const page = await readContextPage(client,{user_id:"u",session_id:"s",chat_id:"42",grant_id:"g",access_hash:"0",
    high_id:0,before_id:null,read_older:false,failures:0,dialog_offset:null},10);
  assert.deepEqual(page.messages.filter(row => row.invitationEligible).map(row => [row.id,row.outgoing]),[[1,false],[2,true]]);
  assert.equal(page.highId,4);
});

test("personal invitations skip backfill, retry, update the same anchor, redact edits and fence revoked grants", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: invitationTestUrl });
  const user = randomUUID(), session = randomUUID(), subject = randomUUID(), person = randomUUID(), chat = "4321";
  const windows: number[][] = [];
  let fail = true, revoke = false;
  const classifier = { enabled:true, contextMinutes:30, contextMessages:8,
    async classify(messages: InvitationMessage[], trigger: number) {
      windows.push(messages.map(message => message.id));
      assert.ok(messages.every(x => x.id >= 3));
      if (fail) return null;
      if (revoke) await db.telegramSelectedChat.deleteMany({where:{sessionId:session,chatId:chat}});
      return {action:"suggest",anchorId:3,title:"Созвон",evidenceIds:[3,trigger],scheduledAt:new Date("2026-11-26T13:00:00Z")};
    } } as unknown as TelegramInvitationClassifier;
  const worker = new PersonalInvitationWorker(db,classifier,{} as AppConfigService);
  const add = (id:number, ago:number, eligible=true) => db.$executeRaw`INSERT INTO telegram_context_messages
    (user_id,session_id,chat_id,message_id,sent_at,outgoing,body,invitation_eligible)
    VALUES (${user}::uuid,${session}::uuid,${chat},${id},now()-${ago}*interval '1 second',false,'Созвонимся?',${eligible})`;
  const rows = () => db.$queryRaw<{status:string;proposed_scheduled_at:Date|null}[]>`SELECT status,proposed_scheduled_at
    FROM meeting_suggestions WHERE user_id=${user}::uuid`;
  try {
    await db.appUser.create({data:{id:user,name:"test"}});
    await db.authIdentity.create({data:{provider:"telegram",userId:user,subject,name:"test"}});
    await db.person.create({data:{id:person,userId:user,name:"Никита"}});
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.personIdentity.create({data:{userId:user,personId:person,provider:"telegram",externalId:chat}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    await add(1,3600);
    await add(2,0,false);
    await add(3,0);
    await add(4,0);
    await worker.runOnce();
    assert.deepEqual(windows,[[3]],"later messages from the same fetched page belong to subsequent jobs");
    const [job] = await db.$queryRaw<{attempts:number;message_id:number}[]>`SELECT attempts,message_id
      FROM telegram_personal_invitation_jobs WHERE user_id=${user}::uuid ORDER BY message_id`;
    assert.deepEqual(job,{attempts:1,message_id:3});
    fail=false;
    await db.$executeRaw`UPDATE telegram_personal_invitation_jobs SET next_at=now() WHERE user_id=${user}::uuid`;
    await worker.runOnce();
    assert.deepEqual(await rows(),[{status:"pending",proposed_scheduled_at:new Date("2026-11-26T13:00:00Z")}]);
    await worker.runOnce();
    assert.deepEqual(windows.at(-1),[3,4]);
    assert.equal((await rows()).length,1);
    await db.$executeRaw`DELETE FROM telegram_context_messages WHERE user_id=${user}::uuid AND message_id=4`;
    assert.deepEqual(await rows(),[{status:"withdrawn",proposed_scheduled_at:null}]);
    await add(4,0);
    await worker.runOnce();
    await db.$executeRaw`UPDATE telegram_context_messages SET body='Позже' WHERE user_id=${user}::uuid AND message_id=4`;
    assert.deepEqual(await rows(),[{status:"withdrawn",proposed_scheduled_at:null}]);
    revoke=true;
    await worker.runOnce();
    assert.equal((await rows()).some(r => r.status==="pending"),false);
  } finally {
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:user}});
    await db.$disconnect();
  }
});

for (const mode of ["llm","rules"] as const) test("mapped voice survives retry and archive verification in "+mode+" mode", {
  skip:!process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const { TelegramContextWorker } = await import("../src/telegram/telegram-context-worker");
  const db = new DatabaseService({datasourceUrl:invitationTestUrl});
  const user = randomUUID(), person = randomUUID(), session = randomUUID(), subject = randomUUID(), chat = "42";
  const date = new Date(Math.ceil(Date.now()/1000)*1000);
  let attempts = 0;
  const dialogs: InvitationMessage[][] = [];
  const classifier = {enabled:mode==="llm",contextMinutes:30,contextMessages:8, async classify(messages:InvitationMessage[]) {
    dialogs.push(messages);
    return messages.at(-1)?.text === "Готов" ? {action:"suggest",anchorId:1,title:"Созвон",
      evidenceIds:[1,2],scheduledAt:new Date(date.getTime()+15*60_000)} : {action:"none"};
  }} as unknown as TelegramInvitationClassifier;
  const transport = {
    readBackgroundPage: async () => ({
      messages:[{id:1,date,outgoing:true,body:"Созвонимся через 15 минут?",invitationEligible:true},
        {id:2,date,outgoing:false,body:"",voiceDocumentId:"900",invitationEligible:true}],
      readHistory:true,accessHash:"10",dialogOffset:null,highId:2,beforeId:null,readOlder:false,backlog:false,
    }),
    async transcribeInvitationVoice(scope:{userId:string;chatId:string;grantId:string},turn:{id:number;voiceDocumentId:string}) {
      assert.equal(scope.userId,user);
      assert.equal(scope.chatId,chat);
      assert.equal(turn.id,2);
      assert.equal(turn.voiceDocumentId,"900");
      if (++attempts === 1) throw new Error("Temporary STT outage");
      return "Готов";
    },
  };
  const config = {telegramContextPageSize:10, telegramContextHeadMs:10_000, telegramContextRefreshMs:60_000, telegramContextPollMs:1000,
    telegramContextLeaseMs:30_000,telegramInvitationMode:mode} as AppConfigService;
  const sync = new TelegramContextWorker(db,transport as never,config);
  const invitations = new PersonalInvitationWorker(db,classifier,config,transport as never);
  try {
    await db.appUser.create({data:{id:user,name:"Owner"}});
    await db.authIdentity.create({data:{provider:"telegram",userId:user,subject,name:"test"}});
    await db.person.create({data:{id:person,userId:user,name:"Contact"}});
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.personIdentity.create({data:{userId:user,personId:person,provider:"telegram",externalId:chat}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    await db.$executeRaw`UPDATE telegram_context_cursors SET invitation_since=now()-interval '1 minute' WHERE user_id=${user}::uuid`;
    await sync.runOnce();
    if (mode==="llm") await invitations.runOnce(); // Text proposal.
    await invitations.runOnce(); // The voice message keeps its position on temporary failure.
    assert.deepEqual(dialogs.map(d=>d.map(m=>m.id)),mode==="llm"?[[1]]:[]);
    await db.$executeRaw`UPDATE telegram_personal_invitation_jobs SET next_at=now() WHERE user_id=${user}::uuid`;
    await invitations.runOnce(); // Stores the transcript.
    if (mode==="rules") {
      assert.equal(await invitations.runOnce(), false);
      const message = await db.telegramContextMessage.findFirstOrThrow({where:{sessionId:session,messageId:2}});
      assert.equal(message.body, "Готов");
      assert.equal(attempts, 2);
      return;
    }
    await invitations.runOnce(); // Classifies the confirmed time.
    assert.deepEqual(dialogs.at(-1)?.map(m=>[m.speaker,m.text]),[["owner","Созвонимся через 15 минут?"],["contact","Готов"]]);
    const suggestion = await db.meetingSuggestion.findFirstOrThrow({where:{userId:user}});
    assert.equal(suggestion.proposedScheduledAt?.toISOString(),new Date(date.getTime()+15*60_000).toISOString());
    await db.$executeRaw`UPDATE telegram_context_cursors SET next_at=now() WHERE user_id=${user}::uuid`;
    await sync.runOnce(); // Re-reading the same audio must retain its text without another STT call.
    assert.equal(await invitations.runOnce(),false);
    assert.equal((await db.meetingSuggestion.findFirstOrThrow({where:{userId:user}})).status,"pending");
    assert.equal(attempts,2);
  } finally {
    await sync.onModuleDestroy();
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:user}});
    await db.$disconnect();
  }
});

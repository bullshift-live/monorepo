import "reflect-metadata";
import assert from "node:assert/strict";
import {randomBytes, randomUUID} from "node:crypto";
import {test} from "node:test";
import {DatabaseService} from "../src/database/database.service";
import {claimChatActions, deferChatActions, finishChatActions, renewChatActions} from "../src/telegram/chat-action-store";

test("Telegram action history fences edits and revocation, replays backfill and preserves manually closed promises", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const userId = randomUUID(), sessionId = randomUUID(), personId = randomUUID();
  const subject = String(randomBytes(6).readUIntBE(0,6)), chatId = "20330407";
  const where = {userId,sessionId,chatId};
  const add = (messageId:number, body:string, days=1, eligible=true) => db.telegramContextMessage.create({
    data: {...where,messageId,body,sentAt:new Date(Date.now()-days*86400000),outgoing:false,
      portraitSourceVerified:true,invitationEligible:eligible},
  });
  const actions = () => db.$queryRaw<{id:string;text:string;status:string;evidence:{quote:string}[]}[]>`SELECT id,text,status,evidence
    FROM telegram_chat_actions WHERE user_id=${userId}::uuid ORDER BY created_at,id`;
  const claim = async () => {
    const batch = await claimChatActions(db);
    assert.ok(batch);
    return batch;
  };
  const promise = (id:number,quote:string,existing_id:string|null=null,status:"open"|"done"="open") => ({
    existing_id,kind:"commitment" as const,actor:"contact" as const,text:"Send the estimate",due_date:null,status,
    evidence:[{message_id:id,quote}],
  });
  try {
    await db.appUser.create({data:{id:userId,name:"Account",personalTelegramEnabled:true}});
    await db.telegramSession.create({data:{id:sessionId,ownerId:userId,telegramUser:{id:subject},
      tokenHash:randomBytes(32),sessionCiphertext:randomBytes(1),sessionIv:randomBytes(12),sessionAuthTag:randomBytes(16)}});
    await db.authIdentity.create({data:{userId,provider:"telegram",subject,name:"Owner"}});
    await db.person.create({data:{id:personId,userId,name:"Alice"}});
    await db.personIdentity.create({data:{userId,personId,provider:"telegram",externalId:chatId}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId}});
    await add(1,"Old",35);
    await add(11,"I will send the estimate");
    await add(12,"Forwarded quote",0,false);
    const initial = await claim();
    assert.deepEqual(initial.messages.map(m=>m.id),[11]);
    assert.equal(await claimChatActions(db),null);
    await finishChatActions(db,initial,[promise(11,"I will send the estimate")]);
    const [task] = await actions();
    assert.equal(task.status,"open");
    await finishChatActions(db,initial,[]);
    await add(20,"The estimate was sent");
    const update = await claim();
    assert.deepEqual(update.messages.map(m=>[m.id,m.is_new]),[[11,false],[20,true]]);
    assert.deepEqual(update.existing.map(i=>i.id),[task.id]);
    await add(25,"Other topic");
    assert.equal(await renewChatActions(db,update),true);
    await finishChatActions(db,update,[promise(20,"The estimate was sent",task.id,"done")]);
    assert.equal((await actions())[0].status,"done");
    assert.deepEqual((await actions())[0].evidence.map(e=>e.quote),["I will send the estimate","The estimate was sent"]);
    await add(9,"Older backfill changes the extraction boundaries");
    const together=await claim();
    const closed={...promise(11,"send the estimate",null,"done"),evidence:[
      {message_id:11,quote:"send the estimate"},{message_id:20,quote:"was sent"},
    ]};
    await finishChatActions(db,together,[closed]);
    assert.equal((await actions())[0].id,task.id);
    // Now the completion shares a checkpoint with the promise, so removing it
    // replays the original turn as well.
    await add(26,"After completion");
    const next = await claim();
    await db.telegramContextMessage.deleteMany({where:{...where,messageId:20}});
    assert.equal(await renewChatActions(db,next),false);
    assert.equal((await actions()).length,0);
    await finishChatActions(db,next,[]);
    const replay = await claim();
    assert.ok(replay.messages.some(m=>m.id===25 && m.is_new));
    await finishChatActions(db,replay,[promise(11,"send the estimate")]);
    await db.$executeRaw`INSERT INTO telegram_chat_action_overrides(id,status) VALUES (${task.id}::uuid,'done')`;
    await add(10,"Earlier detail");
    await add(30,"I will send another estimate");
    const backfill = await claim();
    assert.deepEqual(await actions(),[]);
    assert.deepEqual(backfill.messages.filter(m=>m.is_new).map(m=>m.id),[9,10,11,25,26]);
    await finishChatActions(db,backfill,[promise(11,"send the estimate")]);
    assert.equal((await actions())[0].id,task.id);
    assert.equal((await actions())[0].status,"done");
    const repeat = await claim();
    assert.deepEqual(repeat.messages.filter(m=>m.is_new).map(m=>m.id),[30]);
    assert.equal(repeat.existing.find(i=>i.id===task.id)?.status,"done");
    await finishChatActions(db,repeat,[promise(30,"another estimate")]);
    assert.equal((await actions()).length,2);
    await add(34,"I can send the estimate on December 5");
    const amend=await claim();
    await finishChatActions(db,amend,[{...promise(34,"December 5",task.id),due_date:"2026-12-05",status_changed:false}]);
    assert.equal((await actions()).find(i=>i.id===task.id)?.status,"done"); // due-date correction keeps the manual status
    await add(35,"Actually, cancel the estimate");
    const cancel=await claim();
    assert.equal(cancel.existing.find(i=>i.id===task.id)?.status,"done");
    await finishChatActions(db,cancel,[{...promise(35,"cancel the estimate",task.id),status:"cancelled",status_changed:true}]);
    assert.equal((await actions()).find(i=>i.id===task.id)?.status,"cancelled");
    await add(36,"Any other questions?");
    const later=await claim();
    assert.equal(later.existing.find(i=>i.id===task.id)?.status,"cancelled");
    await finishChatActions(db,later,[]);
    await db.telegramContextMessage.deleteMany({where:{...where,messageId:35}});
    assert.equal((await actions()).find(i=>i.id===task.id)?.status,"done"); // rollback reveals the manual closure
    const noCancellation=await claim();
    await finishChatActions(db,noCancellation,[]);
    await add(38,"I will send an estimate on both December 6 and December 20");
    const repeatedDays=await claim();
    const sameSource=promise(38,"I will send an estimate");
    const delivery=(due_date:string)=>({...sameSource,due_date});
    await finishChatActions(db,repeatedDays,[delivery("2026-12-06"),delivery("2026-12-20"),delivery("2026-12-20")]);
    assert.equal((await actions()).length,4);
    await add(40,"Another message");
    const stale = await claim();
    await db.telegramSelectedChat.delete({where:{sessionId_chatId:{sessionId,chatId}}});
    assert.equal(await renewChatActions(db,stale),false);
    await deferChatActions(db,stale);
    await finishChatActions(db,stale,[promise(40,"Another message")]);
    assert.deepEqual(await actions(),[]);
  } finally {
    await db.appUser.deleteMany({where:{id:userId}});
    await db.$disconnect();
  }
});

test("an explicit reply carries a distant proposal in scope; scope change and relinking fence in-flight updates", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const userId=randomUUID(),sessionId=randomUUID(),personId=randomUUID(),replacement=randomUUID(),chatId="971223";
  try {
    await db.appUser.create({data:{id:userId,name:"Owner",personalTelegramEnabled:true}});
    const subject=String(randomBytes(6).readUIntBE(0,6));
    await db.telegramSession.create({data:{id:sessionId,ownerId:userId,telegramUser:{id:subject},
      tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
    await db.authIdentity.create({data:{userId,provider:"telegram",subject,name:"Owner"}});
    await db.person.createMany({data:[personId,replacement].map(id=>({id,userId,name:"Contact"}))});
    await db.personIdentity.create({data:{userId,personId,provider:"telegram",externalId:chatId}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId}});
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,outgoing,sent_at,body,
      invitation_eligible,portrait_source_verified,action_reply_to_id) SELECT ${userId}::uuid,${sessionId}::uuid,${chatId},n,n=1,
      now()-interval '2 days',CASE n WHEN 1 THEN 'Move to Friday?' WHEN 34 THEN 'Yes' ELSE 'Conversation' END,
      true,true,CASE WHEN n=34 THEN 1 END FROM generate_series(1,34) n`;
    const first=await claimChatActions(db);
    assert.ok(first);
    assert.equal(first.messages.length,32);
    await finishChatActions(db,first,[]);
    const second=await claimChatActions(db);
    assert.ok(second);
    assert.equal(second.messages.length,19);
    assert.ok(second.messages.some(m=>m.id===1 && !m.is_new && m.outgoing));
    assert.equal(second.messages.find(m=>m.id===34)?.reply_to_id,1);
    await db.$executeRaw`UPDATE telegram_context_messages SET action_reply_to_id=NULL
      WHERE user_id=${userId}::uuid AND message_id=34`;
    assert.equal(await renewChatActions(db,second),false);
    const corrected=await claimChatActions(db);
    assert.ok(corrected);
    assert.ok(!corrected.messages.some(m=>m.id===1));
    const lookup={userId,provider:"telegram",externalId:chatId};
    await db.personIdentity.updateMany({where:lookup,data:{personId:replacement}});
    assert.equal(await renewChatActions(db,corrected),false);
    const moved=await claimChatActions(db);
    assert.ok(moved);
    assert.equal(moved.person_id,replacement);
    assert.equal(moved.after_id,0);
    await db.$executeRaw`UPDATE telegram_context_cursors SET portrait_since=now()-interval '1 day' WHERE user_id=${userId}::uuid`;
    assert.equal(await renewChatActions(db,moved),false);
    assert.equal(await claimChatActions(db),null);
  } finally {
    await db.appUser.deleteMany({where:{id:userId}});
    await db.$disconnect();
  }
});

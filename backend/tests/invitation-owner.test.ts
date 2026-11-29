import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { saveInvitationDecision } from "../src/telegram/invitation-owner";
import { currentSnapshot, redactDeleted, sameWindow, stageDialogue, writeDecision } from "../src/telegram/business-dialogue";

test("overlapping deliveries create one pending invitation for the same account, peer and anchor", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID(), subject = randomUUID(), connections = [randomUUID(),randomUUID()];
  const session = randomUUID();
  const update = { id: 1, date: 10, sentAt: 10, revision: 1, speaker: "contact" as const, text: "Созвонимся?", contact: "Анна", edited: false };
  const deliver = (connectionId: string, chatId: string) => db.$transaction(tx =>
    writeDecision(tx,{userId,connectionId,chatId,timeZone:null},update,1,"pending","Созвон",[1]));
  try {
    await db.appUser.create({data:{id:userId,name:"Fixture"}});
    await db.authIdentity.create({data:{userId,provider:"telegram",subject,name:"Fixture"}});
    await db.telegramBusinessConnection.createMany({data:connections.map(id => ({id,telegramSubject:subject,enabled:true,revision:1}))});
    await Promise.all(connections.map(id => deliver(id,"27")));
    const original = await db.meetingSuggestion.findFirstOrThrow({where:{userId,chatId:"27"}});
    const other = connections.find(id => id !== original.connectionId)!;
    const replay = (connectionId: string, trigger: number, status: "pending" | "withdrawn", title: string, date=20, revision=trigger) =>
      db.$transaction(tx => writeDecision(tx,{userId,connectionId,chatId:"27",timeZone:null},
        {...update,id:trigger,date,revision},1,status,title,[1,trigger]));
    await replay(other,3,"pending","Перенос");
    await replay(original.connectionId!,2,"pending","Старая доставка",20,1000);
    const moved = await db.meetingSuggestion.findUniqueOrThrow({where:{id:original.id}});
    assert.equal(moved.title,"Перенос");
    assert.equal(moved.connectionId,other);
    await replay(other,3,"withdrawn","",21,9);
    await replay(original.connectionId!,3,"pending","Повтор",20,1001);
    assert.equal((await db.meetingSuggestion.findUniqueOrThrow({where:{id:original.id}})).status,"withdrawn");
    await db.meetingSuggestion.update({where:{id:original.id},data:{status:"dismissed"}});
    await replay(other,4,"pending","После отказа",22);
    assert.equal((await db.meetingSuggestion.findUniqueOrThrow({where:{id:original.id}})).status,"dismissed");
    const chat = "28";
    await db.telegramSession.create({data:{id:session,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    const person = await db.person.create({data:{id:randomUUID(),userId,name:"Анна"}});
    await db.personIdentity.create({data:{userId,provider:"telegram",externalId:chat,personId:person.id}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    const {grantId} = await db.telegramContextCursor.findFirstOrThrow({where:{userId,sessionId:session,chatId:chat}});
    const fromPersonal = (status: "pending" | "withdrawn", trigger: number) => db.$transaction(tx =>
      saveInvitationDecision(tx,{personalGrantId:grantId},{userId,chatId:chat,anchor:1,trigger,date:10,
        revision:trigger,status,title:status==="pending" ? "Созвон" : "",contact:"Анна",evidence:[1,trigger],proposedAt:null}));
    await Promise.all([deliver(connections[0],chat),fromPersonal("pending",1)]);
    const canonical = await db.meetingSuggestion.findFirstOrThrow({where:{userId,chatId:chat}});
    await fromPersonal("withdrawn",2);
    await deliver(connections[0],chat);
    const cancelled = await db.meetingSuggestion.findUniqueOrThrow({where:{id:canonical.id}});
    assert.equal(cancelled.status,"withdrawn");
    assert.equal(cancelled.personalGrantId,grantId);
    assert.equal(cancelled.connectionId,null);
    assert.equal(await db.meetingSuggestion.count({where:{userId,chatId:"27"}}),1);
    assert.equal(await db.meetingSuggestion.count({where:{userId,chatId:"28"}}),1);
    await fromPersonal("pending",4);
    const bot = {userId,connectionId:connections[0],chatId:chat,timeZone:null};
    const now = Math.floor(Date.now()/1000);
    await db.$transaction(tx=>stageDialogue(tx,bot,{...update,id:4,date:now,sentAt:now,edited:true},8,30));
    assert.equal((await db.meetingSuggestion.findUniqueOrThrow({where:{id:canonical.id}})).status,"withdrawn");
    // A later authoritative business reply takes ownership. An edit observed only by MTProto must redact it.
    await db.$transaction(tx=>writeDecision(tx,bot,{...update,id:5,date:now+1},1,"pending","Скоро",[1,5]));
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body,invitation_eligible)
      VALUES (${userId}::uuid,${session}::uuid,${chat},5,clock_timestamp(),false,'OK',true)`;
    await db.$executeRaw`UPDATE app_users SET personal_telegram_enabled=true WHERE id=${userId}::uuid`;
    await db.$executeRaw`UPDATE telegram_sessions SET app_owner_id=${userId}::uuid WHERE id=${session}::uuid`;
    const lease = randomUUID();
    const cached = [5,8].map(id=>({id,text:"Старая версия",speaker:"contact",sentAt:now}));
    await db.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,peer,title,high_id,dialogue,
      dialogue_expires_at,lease_token) VALUES (${session}::uuid,${chat},'{}','Fixture',8,${JSON.stringify(cached)}::jsonb,
      now()+interval '20 minutes',${lease}::uuid)`;
    await db.$transaction(tx=>stageDialogue(tx,bot,{...update,id:5,date:now,sentAt:now,text:"OK"},8,30));
    const snapshot = await db.$transaction(tx=>stageDialogue(tx,bot,{...update,id:8,date:now,sentAt:now,text:"Увидимся"},8,30));
    assert.ok(snapshot);
    await db.$executeRaw`UPDATE telegram_context_messages SET body='Отмена' WHERE user_id=${userId}::uuid AND message_id=5`;
    assert.equal((await db.meetingSuggestion.findUniqueOrThrow({where:{id:canonical.id}})).status,"withdrawn");
    const current = await db.$transaction(tx=>currentSnapshot(tx,snapshot));
    assert.ok(current && !sameWindow(snapshot,current));
    assert.ok(!current.entries.some(e=>e.id===5 && e.text));
    const [selected] = await db.$queryRaw<{dialogue:{id:number}[];lease_token:string|null}[]>`SELECT dialogue,lease_token
      FROM telegram_personal_invitation_cursors WHERE session_id=${session}::uuid AND chat_id=${chat}`;
    assert.deepEqual(selected.dialogue.map(t=>t.id),[8]);
    assert.equal(selected.lease_token,null);
    await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body,invitation_eligible)
      VALUES (${userId}::uuid,${session}::uuid,${chat},8,clock_timestamp(),false,'Увидимся',true)`;
    await db.$executeRaw`DELETE FROM telegram_context_messages WHERE user_id=${userId}::uuid AND message_id=8`;
    assert.equal(await db.$transaction(tx=>currentSnapshot(tx,snapshot)),undefined);
    const [afterDelete] = await db.$queryRaw<{dialogue:unknown[]}[]>`SELECT dialogue FROM telegram_personal_invitation_cursors
      WHERE session_id=${session}::uuid AND chat_id=${chat}`;
    assert.deepEqual(afterDelete.dialogue,[]);
    await db.$transaction(tx=>saveInvitationDecision(tx,{personalGrantId:grantId},{userId,chatId:chat,anchor:1,trigger:6,date:now+2,
      revision:6,status:"pending",title:"Встреча",contact:"Анна",evidence:[1,6],proposedAt:null}));
    await db.$transaction(tx=>redactDeleted(tx,bot,[6],10));
    await db.$transaction(tx=>saveInvitationDecision(tx,{personalGrantId:grantId},{userId,chatId:chat,anchor:1,trigger:7,date:now+3,
      revision:7,status:"pending",title:"Задержанный ответ",contact:"Анна",evidence:[1,6,7],proposedAt:null}));
    assert.equal((await db.meetingSuggestion.findUniqueOrThrow({where:{id:canonical.id}})).status,"withdrawn");
  } finally {
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:userId}});
    await db.telegramBusinessConnection.deleteMany({where:{id:{in:connections}}});
    await db.$disconnect();
  }
});

require("reflect-metadata");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID,randomBytes} = require("node:crypto");
const {DatabaseService} = require("../dist/database/database.service");
const {PeopleService} = require("../dist/people/people.service");
const {MeetingsService} = require("../dist/meetings/meetings.service");
const {KnowledgeService} = require("../dist/knowledge/knowledge.service");

test("meeting correspondence follows participants, explicit grants and source revocation", {skip:!process.env.MCP_TEST_DATABASE_URL}, async t => {
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const owner=randomUUID(), session=randomUUID(), subject=randomUUID(), group="-100741", dm="742", grant=randomUUID();
  const people=new PeopleService(db), meetings=new MeetingsService(db,people);
  const knowledge=new KnowledgeService(db,{}, {search:async()=>[],searchMailbox:async()=>[]});
  await db.appUser.create({data:{id:owner,name:"Owner",personalTelegramEnabled:true}});
  t.after(async()=>{await db.appUser.deleteMany({where:{id:owner}});await db.$disconnect();});
  await db.authIdentity.create({data:{userId:owner,provider:"telegram",subject,name:"Owner"}});
  await db.telegramSession.create({data:{id:session,ownerId:owner,telegramUser:{id:subject},tokenHash:randomBytes(32),
    sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
  await db.telegramSelectedChat.createMany({data:[group,dm].map(chatId=>({sessionId:session,chatId}))});
  const ada=await people.create(owner,{name:"Ada",emails:["ADA@Example.test"],telegram_chat_id:dm});
  assert.deepEqual(ada.emails,["ada@example.test"]);
  assert.equal((await people.get(owner,ada.id)).telegram_chat_id,dm);
  await assert.rejects(people.create(owner,{name:"Duplicate",telegram_chat_id:dm}),/another contact/);
  await assert.rejects(people.update(owner,ada.id,{telegram_chat_id:group}),/Invalid contact/);
  const meeting=await meetings.create(owner,{title:"Delivery",person_ids:[ada.id],goals:["Confirm delivery"]});
  const box=await db.gmailMailbox.create({data:{id:randomUUID(),userId:owner,googleSub:"mail",email:"owner@example.test",refreshToken:"fixture",knowledgeEnabled:true}});
  const documentIds=[];
  for (const sender of ["colleague@example.test","ada@example.test"]) {
    const doc=await db.knowledgeItem.create({data:{id:randomUUID(),userId:owner,kind:"document",title:sender,
      gmailMailboxId:box.id,contentDigest:"fixture",originKey:"gmail:"+box.id+":"+sender}});
    await db.knowledgePassage.create({data:{itemId:doc.id,ordinal:0,text:"Reserve is eleven days",location:"Gmail · Sender <"+sender+">"}});
    documentIds.push(doc.id);
  }
  const {KnowledgeEmbeddingsService}=require("../dist/knowledge/knowledge-embeddings.service");
  await db.$executeRaw`UPDATE knowledge_passages SET embedding='[1,0]'::vector,embedding_model='fixture',embedding_dimensions=2
    WHERE item_id=ANY(${documentIds}::uuid[])`;
  const embeddings=new KnowledgeEmbeddingsService(db,{model:"fixture",dimensions:2,isConfigured:()=>true,embed:async()=>[[1,0]]});
  const semantic=await embeddings.searchMailbox(owner,meeting.id,"buffer",new AbortController().signal);
  assert.equal(semantic[0]?.item_id,documentIds[1]);
  const reserve=await knowledge.retrieve(owner,meeting.id,"Reserve","automatic",false,new AbortController().signal);
  assert.deepEqual(reserve.map(hit=>hit.item_id),documentIds.reverse());
  await db.$executeRaw`UPDATE telegram_context_cursors SET checked=true,fresh_until=now()+interval '1 hour'
    WHERE session_id=${session}::uuid AND chat_id=${dm}`;
  await db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body)
    VALUES (${owner}::uuid,${session}::uuid,${dm},4,now(),false,'Deposit is 30 percent')`;
  const deposit=()=>knowledge.retrieve(owner,meeting.id,"Deposit","automatic",false,new AbortController().signal);
  assert.equal((await deposit())[0]?.excerpt,"Deposit is 30 percent");
  await meetings.update(owner,meeting.id,{person_ids:[]});
  assert.deepEqual(await deposit(),[]);
  await meetings.saveTelegramChats(owner,meeting.id,{chat_ids:[dm]});
  assert.equal((await deposit())[0]?.excerpt,"Deposit is 30 percent");
  await db.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,grant_id,peer,title,high_id)
    VALUES (${session}::uuid,${group},${grant}::uuid,'{"kind":"chat"}'::jsonb,'Project',2)`;
  await db.$executeRaw`INSERT INTO telegram_group_notification_messages(session_id,chat_id,grant_id,message_id,outgoing,body,sent_at)
    VALUES (${session}::uuid,${group},${grant}::uuid,2,false,'Delivery is Monday',now())`;
  const hints=()=>knowledge.retrieve(owner,meeting.id,"Delivery is Friday","automatic",false,new AbortController().signal);
  assert.deepEqual(await hints(),[]);
  await meetings.saveTelegramChats(owner,meeting.id,{chat_ids:[group]});
  await assert.rejects(meetings.saveTelegramChats(owner,meeting.id,{chat_ids:["-999"]}),/authorized/);
  assert.deepEqual(await meetings.telegramChats(owner,meeting.id),[group]);
  const hits=await hints();
  assert.equal((await knowledge.authorized(owner,meeting.id,hits))[0].excerpt,"Delivery is Monday");
  assert.match(hits[0].locator,/#2/);
  assert.equal(hits[0].url,'https://t.me/c/741/2');
  await db.telegramSelectedChat.delete({where:{sessionId_chatId:{sessionId:session,chatId:group}}});
  assert.deepEqual(await knowledge.authorized(owner,meeting.id,hits),[]);
  assert.deepEqual(await hints(),[]);
  assert.deepEqual(await meetings.telegramChats(owner,meeting.id),[]);
});

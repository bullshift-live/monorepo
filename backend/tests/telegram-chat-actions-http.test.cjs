require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("a proposal, acceptance, delivery and deselection update the real contact card", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { DatabaseService } = require("../dist/database/database.service");
  const { AuthService } = require("../dist/auth/auth.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { TelegramChatActionWorker } = require("../dist/telegram/chat-action-worker");
  const app = await NestFactory.create(AppModule, {logger:false, abortOnError:false});
  const db = app.get(DatabaseService);
  const worker = app.get(TelegramChatActionWorker);
  const llm = app.get(OpenRouterService);
  t.mock.method(worker, "onApplicationBootstrap", () => {});
  await app.listen(0, "127.0.0.1");
  t.mock.method(llm, "isConfigured", () => true);
  const agreement = "Начать пилот в пятницу";
  const task = "Прислать смету";
  const proposal = {message_id:11,quote:"Давай начнём пилот в пятницу?"};
  const accepted = {message_id:12,quote:"Согласен, запускаем пилот в пятницу."};
  const promise = {message_id:12,quote:"Я пришлю смету."};
  const done = {message_id:13,quote:"Смету отправил."};
  const outputs = [];
  let knownTask;
  t.mock.method(llm,"completeJson",async (_system, raw) => {
    const {messages,existing} = JSON.parse(raw);
    const newest = messages.filter(m => m.is_new).at(-1).id;
    outputs.push(newest);
    if (newest === 11) return {updates:[]};
    if (newest === 12) return {updates:[
      {existing_id:null,kind:"agreement",actor:"both",text:agreement,due_date:null,status:"open",status_changed:false,evidence:[proposal,accepted]},
      {existing_id:null,kind:"commitment",actor:"contact",text:task,due_date:null,status:"open",status_changed:false,evidence:[promise]},
    ]};
    assert.equal(existing.find(row => row.kind==="commitment").id,knownTask);
    return {updates:[{existing_id:knownTask,kind:"commitment",actor:"contact",text:task,due_date:null,status:"done",status_changed:true,evidence:[done]}]};
  });

  const sessionId=randomUUID(), personId=randomUUID(), subject=String(randomBytes(6).readUIntBE(0,6));
  const peer=String(randomBytes(5).readUIntBE(0,5));
  let userId;
  try {
    const account=await app.get(AuthService).authenticateIdentity({provider:"telegram",subject,name:"Owner"});
    userId=account.user.id;
    await db.telegramSession.create({data:{id:sessionId,ownerId:userId,telegramUser:{id:subject},tokenHash:randomBytes(32),
      sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
    await db.appUser.update({where:{id:userId},data:{personalTelegramEnabled:true}});
    await db.person.create({data:{id:personId,userId,name:"Ирина"}});
    await db.personIdentity.create({data:{userId,personId,provider:"telegram",externalId:peer}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId:peer}});
    const url=(await app.getUrl())+"/api/people/"+personId;
    async function read(suffix="") {
      const res=await fetch(url+suffix,{headers:{Authorization:"Bearer "+account.access_token}});
      assert.equal(res.status,200);
      return res.json();
    }
    async function send(id,body,outgoing) {
      await db.telegramContextMessage.create({data:{userId,sessionId,chatId:peer,messageId:id,sentAt:new Date(),
        outgoing,body,invitationEligible:true,portraitSourceVerified:true}});
      assert.equal(await worker.runOnce(),true);
    }
    await send(11,proposal.quote,true);
    assert.deepEqual((await read()).agreements,[]);
    await send(12,accepted.quote+" "+promise.quote,false);
    let card=await read();
    assert.deepEqual(card.agreements,[agreement]);
    assert.deepEqual(card.telegram_agreements[0].evidence.map(ref=>ref.actor),["owner","contact"]);
    assert.equal(card.open_commitments[0].who,"Ирина");
    assert.equal(card.open_commitments[0].source,"telegram");
    knownTask=card.open_commitments[0].id;
    await send(13,done.quote,false);
    assert.deepEqual((await read()).open_commitments,[]);
    assert.equal((await read("/commitments?status=closed"))[0].id,knownTask);
    assert.deepEqual(outputs,[11,12,13]);
    await db.telegramSelectedChat.deleteMany({where:{sessionId,chatId:peer}});
    card=await read();
    assert.deepEqual(card.agreements,[]);
    assert.deepEqual(await read("/commitments?status=all"),[]);
  } finally {
    if (userId) await db.appUser.deleteMany({where:{id:userId}});
    await db.telegramSession.deleteMany({where:{id:sessionId}});
    await app.close();
  }
});

require("reflect-metadata");
const assert = require("node:assert/strict");
const {randomUUID,randomBytes} = require("node:crypto");
const {test} = require("node:test");

test("the contact API paginates both task sources and preserves independent decisions and manual status", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const {NestFactory} = require("@nestjs/core");
  const {AppModule} = require("../dist/app.module");
  const {DatabaseService} = require("../dist/database/database.service");
  const {AuthService} = require("../dist/auth/auth.service");
  const app = await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  const db = app.get(DatabaseService);
  const users = [];
  t.after(async () => {
    try { await db.appUser.deleteMany({where:{id:{in:users}}}); }
    finally { await app.close(); }
  });
  await app.listen(0,"127.0.0.1");
  const login = async () => {
    const subject = String(randomBytes(6).readUIntBE(0,6));
    const result = await app.get(AuthService).authenticateIdentity({provider:"telegram",subject,name:"Test"});
    users.push(result.user.id);
    return {...result,subject};
  };
  const owner = await login(), outsider = await login(), userId = owner.user.id;
  const base = (await app.getUrl())+"/api";
  const request = (path,who=owner,data) => fetch(base+path,{
    headers:{Authorization:"Bearer "+who.access_token,"Content-Type":"application/json"},
    ...(data && {method:"PATCH",body:JSON.stringify(data)}),
  });
  const read = async path => { const res = await request(path); assert.equal(res.status,200); return res.json(); };
  const person = await db.person.create({data:{id:randomUUID(),userId,name:"Аня"}});
  const another = await db.person.create({data:{id:randomUUID(),userId,name:"Лена"}});
  const session = await db.telegramSession.create({data:{id:randomUUID(),ownerId:userId,telegramUser:{id:owner.subject},
    tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
  await db.appUser.update({where:{id:userId},data:{personalTelegramEnabled:true}});
  const chatId = "7753";
  await db.personIdentity.create({data:{userId,personId:person.id,provider:"telegram",externalId:chatId}});
  await db.telegramSelectedChat.create({data:{sessionId:session.id,chatId}});
  const [{grant_id}] = await db.$queryRaw`SELECT grant_id FROM telegram_portrait_grants WHERE user_id=${userId}::uuid AND person_id=${person.id}::uuid`;
  await db.$executeRaw`INSERT INTO telegram_chat_action_checkpoints(grant_id,end_id) VALUES (${grant_id}::uuid,5)`;
  async function add(kind,actor,text,dueDate,quote,status="open") {
    const [{id}] = await db.$queryRaw`INSERT INTO telegram_chat_action_items(grant_id,person_id,origin_key)
      VALUES (${grant_id}::uuid,${person.id}::uuid,${text}) RETURNING id`;
    const evidence = [{message_id:1,actor:"contact",quote,sent_at:new Date().toISOString()}];
    await db.$executeRaw`INSERT INTO telegram_chat_action_versions(grant_id,end_id,item_id,kind,actor,text,due_date,status,evidence)
      VALUES (${grant_id}::uuid,5,${id}::uuid,${kind},${actor},${text},${dueDate}::date,${status},${JSON.stringify(evidence)}::jsonb)`;
    return {id,text,evidence};
  }
  const agreed = await add("agreement","both","Запуск в среду",null,"Да, в среду");
  await add("agreement","both","Отменённая встреча",null,"Отменили","cancelled");
  const first = await add("commitment","contact","Прислать смету","2030-01-01","Я пришлю смету");
  const last = await add("commitment","owner","Проверить смету","2030-01-03","Я проверю");
  const saved = "Обсудить бюджет";
  await db.knowledgeItem.create({data:{userId,personId:person.id,kind:"decision",status:"ready",title:saved}});
  const meeting = await db.meeting.create({data:{id:randomUUID(),userId,personId:person.id,title:"Созвон",type:"negotiation",goals:[{text:"Сверить сроки"}]}});
  const report = await db.meetingReport.create({data:{id:randomUUID(),meetingId:meeting.id,status:"ready",confirmedAt:new Date()}});
  const fromReport = await db.commitment.create({data:{personId:person.id,reportId:report.id,status:"open",sourceKey:"report",
    what:"Написать отчёт",who:"Аня",dueDate:new Date("2030-01-02"),eventIds:[1]}});
  const detail = "/people/"+person.id;
  const card = await read(detail);
  assert.deepEqual(card.agreements,[saved,agreed.text]);
  assert.deepEqual(card.telegram_agreements,[{...agreed,chat_id:chatId}]);
  assert.deepEqual(card.open_commitments.map(c=>c.id),[first.id,fromReport.id,last.id]);
  const [tg,reportRow,ownerTask] = card.open_commitments;
  assert.equal(tg.who,person.name);
  assert.equal(ownerTask.who,"Вы");
  assert.equal(tg.due_date,"2030-01-01");
  assert.equal(tg.meeting_id,null);
  assert.equal(tg.source,"telegram");
  assert.deepEqual(tg.evidence,first.evidence);
  assert.equal(reportRow.meeting_id,meeting.id);
  assert.deepEqual((await read(detail+"/commitments?limit=1&offset=1")).map(c=>c.id),[fromReport.id]);
  assert.deepEqual((await read("/people/"+another.id)).open_commitments,[]);
  assert.equal((await request(detail+"/commitments",outsider)).status,404);
  const patch = (id,who,data) => request("/commitments/"+id,who,data);
  assert.equal((await patch(first.id,outsider,{status:"done"})).status,404);
  assert.equal((await patch(agreed.id,owner,{status:"cancelled"})).status,404);
  assert.equal((await patch(first.id,owner,{due_date:null})).status,400);
  const done = await patch(first.id,owner,{status:"done"});
  assert.equal(done.status,200);
  const closed = await done.json();
  assert.equal(closed.status,"done");
  assert.ok(closed.updated_at > tg.updated_at);
  const reopen = await patch(first.id,owner,{status:"open"});
  assert.equal(reopen.status,200);
  const reopened = await reopen.json();
  assert.ok(reopened.updated_at > closed.updated_at);
  assert.equal(reopened.status,"open");
  assert.equal((await patch(first.id,owner,{status:"done"})).status,200);
  assert.deepEqual((await read(detail+"/commitments?status=closed")).map(c=>c.id),[first.id]);
  await db.knowledgeItem.create({data:{userId,personId:person.id,kind:"decision",status:"ready",title:agreed.text}});
  assert.deepEqual((await read(detail)).agreements.sort(),[saved,agreed.text].sort());
  // Simulate a source rewind committing after PATCH initially finds the task.
  // A fresh read under the queue's lock must see that the version was removed.
  const racing = await add("commitment","contact","Подготовить тест",null,"Подготовлю тест");
  let edit;
  await db.$transaction(async tx => {
    await tx.$queryRaw`SELECT grant_id FROM telegram_chat_action_cursors WHERE grant_id=${grant_id}::uuid FOR UPDATE`;
    edit = patch(racing.id,owner,{status:"done"});
    let blocked = false;
    for (let retry=0; retry<150 && !blocked; retry++) {
      const [row] = await db.$queryRaw`SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'
          AND query LIKE '%FOR NO KEY UPDATE OF q%') AS blocked`;
      blocked = row.blocked;
      if (!blocked) await new Promise(resolve => setTimeout(resolve,10));
    }
    assert.ok(blocked,"PATCH should wait for the chat action cursor");
    await tx.$executeRaw`DELETE FROM telegram_chat_action_versions WHERE item_id=${racing.id}::uuid`;
  });
  assert.equal((await edit).status,404);
  const [orphan] = await db.$queryRaw`SELECT count(*)::int AS count FROM telegram_chat_action_overrides WHERE id=${racing.id}::uuid`;
  assert.equal(orphan.count,0);
  await db.telegramSelectedChat.deleteMany({where:{sessionId:session.id,chatId}});
  const revoked = await read(detail);
  assert.deepEqual(revoked.telegram_agreements,[]);
  assert.deepEqual(revoked.agreements.sort(),[saved,agreed.text].sort());
  assert.deepEqual(revoked.open_commitments.map(c=>c.id),[fromReport.id]);
  assert.deepEqual(await read(detail+"/commitments?status=closed"),[]);
  assert.equal((await patch(first.id,owner,{status:"open"})).status,404);
});

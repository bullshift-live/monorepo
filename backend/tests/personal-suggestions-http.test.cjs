require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");

test("personal invitation API follows the original active grant and preserves accepted meetings on deselection", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 30000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.AUTO_PREPARATION_ENABLED = "false";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { TelegramClientService } = require("../dist/telegram/telegram-client.service");
  const { TelegramSessionStore } = require("../dist/telegram/telegram-session.store");
  const app = await NestFactory.create(AppModule, { logger: false });
  const db = app.get(DatabaseService), auth = app.get(AuthService), store = app.get(TelegramSessionStore);
  const subject = randomUUID(), accounts = [], sessions = [];
  try {
    await app.listen(0, "127.0.0.1");
    const url = (await app.getUrl()) + "/api/meeting-suggestions";
    for (const id of [subject, randomUUID()]) accounts.push(await auth.authenticateIdentity({provider:"telegram",subject:id,name:"Fixture"}));
    const [owner, other] = accounts;
    async function api(path = "", account = owner, sessionToken) {
      const r = await fetch(url + path, {method:path ? "POST" : "GET",headers:{
        Authorization:"Bearer " + account.access_token, ...(sessionToken && {"X-Telegram-Session":sessionToken}),
      }});
      return {status:r.status, body:await r.json()};
    }
    for (let i=0; i<2; i++) sessions.push(await store.create("fixture",{id:subject}));
    const [source, alternate] = sessions;
    const userId = owner.user.id, chatId = "121";
    const person = await db.person.create({data:{id:randomUUID(),userId,name:"Анна"}});
    await db.personIdentity.create({data:{userId,personId:person.id,provider:"telegram",externalId:chatId}});
    await store.setSelectedChatIds(source.sessionId,[chatId]);
    await store.setSelectedChatIds(alternate.sessionId,[chatId]);
    const { grantId } = await db.telegramContextCursor.findFirstOrThrow({where:{sessionId:source.sessionId,chatId}});
    const [first, second] = [randomUUID(),randomUUID()];
    for (const [index, id] of [first, second].entries()) {
      await db.$executeRaw`INSERT INTO meeting_suggestions(id,user_id,personal_grant_id,chat_id,message_id,message_date,revision,contact_name,title)
        VALUES (${id}::uuid,${userId}::uuid,${grantId}::uuid,${chatId},${index + 1},100,101,${person.name},${"Созвон"})`;
    }
    assert.deepEqual((await api("",other)).body.suggestions,[]);
    assert.equal((await api("/"+first+"/accept",other)).status,404);
    assert.deepEqual((await api()).body.suggestions.map(s=>s.id).sort(),[first,second].sort());
    assert.equal((await api("/"+second+"/dismiss")).status,200);
    assert.equal((await api("/"+first+"/prepare",owner,alternate.token)).status,404);
    assert.equal(await db.meeting.count({where:{userId}}),0);
    await db.telegramSession.update({where:{id:source.sessionId},data:{expiresAt:new Date(0)}});
    assert.deepEqual((await api()).body.suggestions,[]);
    assert.equal((await api("/"+first+"/accept")).status,404);
    await db.telegramSession.update({where:{id:source.sessionId},data:{expiresAt:new Date(Date.now()+86_400_000)}});
    const accepted = await api("/"+first+"/accept");
    assert.equal(accepted.status,200,JSON.stringify(accepted));
    const meetingId = accepted.body.meeting_id;
    t.mock.method(app.get(TelegramClientService), "readContactHistory", async (sessionId, contacts) => {
      assert.equal(sessionId, source.sessionId);
      assert.deepEqual(contacts, [chatId]);
      return new Map([[chatId, "Ранее согласованное время"]]);
    });
    const prepared = await api("/"+first+"/prepare");
    assert.equal(prepared.status,202,JSON.stringify(prepared));
    assert.equal(prepared.body.history_status,"imported");
    assert.equal(await db.meetingMaterial.count({where:{meetingId}}),1);
    await store.setSelectedChatIds(source.sessionId,[]);
    assert.equal((await api("/"+first+"/prepare",owner,alternate.token)).status,404);
    assert.equal(await db.meetingSuggestion.count({where:{userId}}),0);
    assert.equal(await db.meetingMaterial.count({where:{meetingId}}),0);
    assert.equal(await db.meeting.count({where:{id:meetingId,userId}}),1);
  } finally {
    await db.telegramSession.deleteMany({where:{id:{in:sessions.map(s=>s.sessionId)}}});
    await db.appUser.deleteMany({where:{id:{in:accounts.map(a=>a.user.id)}}});
    await app.close();
  }
});

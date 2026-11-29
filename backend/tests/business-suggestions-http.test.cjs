require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomInt, randomBytes } = require("node:crypto");

test("business invitations stay owner-scoped and create a meeting only after confirmation", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 30000,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  // This scenario drives preparation manually after importing history.
  process.env.AUTO_PREPARATION_ENABLED = "false";
  process.env.TELEGRAM_INVITATION_MODE = "rules";
  process.env.TELEGRAM_BUSINESS_WEBHOOK_SECRET = randomUUID();
  process.env.TELEGRAM_SESSION_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { TelegramClientService } = require("../dist/telegram/telegram-client.service");
  const { TelegramSessionStore } = require("../dist/telegram/telegram-session.store");
  const { MaterialEmbeddingsService } = require("../dist/meetings/material-embeddings.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const app = await NestFactory.create(AppModule, { logger: false });
  const auth = app.get(AuthService), db = app.get(DatabaseService);
  const subject = randomInt(100000, 100000000), connectionId = randomUUID();
  const owners = [];
  let telegramSession, prompt;
  t.mock.method(app.get(MaterialEmbeddingsService), "isConfigured", () => false);
  t.mock.method(app.get(OpenRouterService), "complete", async function* (input) {
    prompt = JSON.parse(input);
    yield {event:"token",data:{text:JSON.stringify({key_arguments:[{text:"Срок 14 дней",source_ids:["material_1"]}],
      expected_objections:[],questions:[],red_lines:[]})}};
  });
  try {
    await app.listen(0, "127.0.0.1");
    const base = await app.getUrl();
    async function login(id) {
      const account = await auth.authenticateIdentity({ provider: "telegram", subject: String(id), name: "Owner" });
      owners.push(account.user.id);
      return account;
    }
    const owner = await login(subject), other = await login(subject + 1);
    async function api(method,path,body,token = owner.access_token, secret) {
      const res = await fetch(base + "/api/" + path, { method, headers: { "Content-Type": "application/json",
        Authorization: "Bearer " + token, ...(secret && { "X-Telegram-Bot-Api-Secret-Token": secret }) },
        ...(body && { body: JSON.stringify(body) }) });
      return { code: res.status, data: await res.json() };
    }
    const webhook = (update_id, event, secret = process.env.TELEGRAM_BUSINESS_WEBHOOK_SECRET) =>
      api("POST","telegram/business/webhook",{ update_id, ...event },owner.access_token,secret);
    const connection = enabled => ({business_connection:{id:connectionId,user:{id:subject},is_enabled:enabled}});
    const chat = {id: subject + 20, type:"private",first_name:"Ирина"};
    const message = (message_id, text, edit_date) => ({ business_connection_id:connectionId, chat,from:{id:chat.id},
      message_id, text, date:1010, edit_date });
    const invite = "Давай созвонимся завтра в 15:00?";
    const list = async token => (await api("GET","meeting-suggestions",undefined,token)).data.suggestions;
    assert.equal((await webhook(1,connection(true),"wrong")).code,401);
    await webhook(1,connection(true));
    await webhook(2,{business_message:message(9,"Спасибо!")});
    await Promise.all([1,2].map(() => webhook(3,{business_message:message(10,invite)})));
    assert.equal(await db.meeting.count({where:{userId:owner.user.id}}),0);
    assert.equal(await db.person.count({where:{userId:owner.user.id}}),0);
    const [s] = await list();
    assert.equal(s.title,invite); assert.equal(s.contact_name,"Ирина");
    assert.deepEqual(await list(other.access_token),[]);
    const path = "meeting-suggestions/" + s.id;
    assert.equal((await api("POST",path + "/accept",{},other.access_token)).code,404);
    const stranger = await db.person.create({data:{id:randomUUID(),name:"Elsewhere",userId:other.user.id}});
    assert.equal((await api("POST",path+"/accept",{person_id:stranger.id})).code,404);
    const existing = await db.person.create({data:{id:randomUUID(),name:"Ирина",userId:owner.user.id}});
    const originalTime = "2027-01-10T12:00:00.000Z";
    await db.meetingSuggestion.update({where:{id:s.id},data:{proposedScheduledAt:new Date(originalTime)}});
    assert.equal((await list())[0].proposed_scheduled_at,originalTime);
    const accepted = await Promise.all([1,2].map(() => api("POST",path + "/accept",{person_id:existing.id})));
    assert.ok(accepted.every(a => a.code === 200),JSON.stringify(accepted));
    assert.equal(accepted[0].data.meeting_id,accepted[1].data.meeting_id);
    assert.equal(await db.meeting.count({where:{userId:owner.user.id}}),1);
    const firstDraft = await db.meeting.findUniqueOrThrow({where:{id:accepted[0].data.meeting_id}});
    assert.equal(firstDraft.personId,existing.id);
    for (const action of ["accept","prepare"]) {
      assert.equal((await api("POST",path + "/" + action,{person_id:randomUUID()})).code,409);
    }
    assert.equal(firstDraft.scheduledAt,null);
    assert.equal((await api("POST",path + "/accept",{confirmed_scheduled_at:originalTime})).code,409);
    assert.equal((await api("POST",path + "/accept",{confirmed_scheduled_at:null})).code,200);
    assert.deepEqual(await list(),[]);
    assert.equal(await db.meetingMaterial.count({where:{meetingId:accepted[0].data.meeting_id}}),0);

    await webhook(4,{business_message:message(11,invite)});
    await webhook(5,{edited_business_message:message(11,"Встречи не будет",1011)});
    await webhook(4,{business_message:message(11,invite)});
    assert.deepEqual(await list(),[]);
    await webhook(6,{edited_business_message:message(11,invite,1012)});
    const [pending] = await list();
    assert.equal(pending.person_id,existing.id);
    assert.equal((await api("POST","meeting-suggestions/"+pending.id+"/dismiss",{})).code,200);
    assert.equal((await api("POST","meeting-suggestions/"+pending.id+"/accept",{})).code,409);
    await webhook(7,{business_message:message(13,invite)});
    await webhook(8,{deleted_business_messages:{business_connection_id:connectionId,chat,message_ids:[13]}});
    await webhook(7,{business_message:message(13,invite)});
    assert.deepEqual(await list(),[]);
    await webhook(18,{deleted_business_messages:{business_connection_id:connectionId,chat,message_ids:[18]}});
    await webhook(17,{business_message:message(18,invite)});
    await webhook(20,{edited_business_message:message(19,"Встречи не будет",1011)});
    await webhook(19,{business_message:message(19,invite)});
    assert.deepEqual(await list(),[]);
    await webhook(9,{business_message:message(14,invite)});
    await webhook(10,connection(false));
    await webhook(1,connection(true));
    assert.deepEqual(await list(),[]);
    assert.equal(await db.meeting.count({where:{userId:owner.user.id}}),1);

    // Old messages enter the first briefing through the user session, even before embeddings exist.
    const store = app.get(TelegramSessionStore);
    telegramSession = await store.create("test-transport", { id: String(subject) });
    await store.setSelectedChatIds(telegramSession.sessionId, [String(chat.id)]);
    t.mock.method(app.get(TelegramClientService), "readContactHistory", async (session, ids) => {
      assert.equal(session,telegramSession.sessionId);
      assert.deepEqual(ids,[String(chat.id)]);
      return new Map([[String(chat.id),"Согласованный ранее срок 14 дней"]]);
    });
    const meetingUrl = "meetings/" + accepted[0].data.meeting_id;
    const history = await fetch(base + "/api/" + meetingUrl + "/telegram-history", { method:"POST",
      headers:{"Content-Type":"application/json",Authorization:"Bearer "+owner.access_token,"X-Telegram-Session":telegramSession.token},
      body:JSON.stringify({person_ids:[existing.id]}) });
    assert.ok(history.ok, await history.text());
    assert.equal((await api("POST",meetingUrl+"/prepare",{})).code,202);
    let briefing;
    for (let i=0;i<80;i++) {
      briefing=(await api("GET",meetingUrl+"/briefing")).data;
      if (["ready","failed"].includes(briefing.status)) break;
      await new Promise(resolve => setTimeout(resolve,100));
    }
    assert.equal(briefing.status,"ready",JSON.stringify(briefing));
    assert.match(prompt.untrusted_material_fragments[0].excerpt,/14 дней/);
    assert.match(prompt.untrusted_material_fragments[0].title,/Ирина/);
    assert.equal(briefing.briefing.sources[0].kind,"material");
    await api("PATCH",meetingUrl,{person_ids:[]});
    assert.notEqual((await api("GET",meetingUrl+"/briefing")).data.status,"ready");

    await t.test("one confirmation prepares the briefing using only the authorized original chat", async () => {
      await webhook(100,connection(true));
      const grant = { userId: owner.user.id, sessionId: telegramSession.sessionId, chatId: String(chat.id) };
      const cursor = () => db.telegramContextCursor.findFirstOrThrow({ where: grant });
      const before = await cursor();
      await db.telegramContextCursor.updateMany({ where: grant, data: { nextAt: new Date(Date.now() + 300000) } });
      await webhook(101,{business_message:message(101,invite)});
      const woken = await cursor();
      assert.equal(woken.webhookGeneration, before.webhookGeneration + 1n);
      assert.ok(woken.lastWebhookAt && woken.nextAt.getTime() <= Date.now());
      assert.equal(woken.highId,before.highId);
      const deletion = { deleted_business_messages: { business_connection_id: connectionId, chat, message_ids: [200,200] } };
      assert.equal((await webhook(102,deletion)).code,200);
      const targeted = () => db.telegramContextVerification.findMany({ where: { grantId: before.grantId } });
      assert.deepEqual((await targeted()).map(row => [row.messageId,row.generation]), [[200,woken.webhookGeneration+1n]]);
      assert.equal((await webhook(102,deletion)).code,200);
      assert.equal((await targeted()).length,1);
      const [suggestion] = await list();
      const suggestionPath = "meeting-suggestions/" + suggestion.id;
      const prepare = (token, appToken = owner.access_token, body = {}) => fetch(base + "/api/" + suggestionPath + "/prepare", {
        method: "POST", headers: { Authorization: "Bearer " + appToken, "Content-Type":"application/json", ...(token && {"X-Telegram-Session":token}) },
        body: JSON.stringify(body),
      });
      assert.equal((await prepare("invalid")).status,401);
      assert.equal((await prepare(telegramSession.token,other.access_token)).status,403);
      assert.equal((await list())[0].id,suggestion.id);
      const count = await db.meeting.count({where:{userId:owner.user.id}});
      const rescheduled = "2027-01-11T12:00:00.000Z";
      await db.meetingSuggestion.update({where:{id:suggestion.id},data:{proposedScheduledAt:new Date(originalTime)}});
      const previouslyShown = (await list())[0].proposed_scheduled_at;
      await db.meetingSuggestion.update({where:{id:suggestion.id},data:{proposedScheduledAt:new Date(rescheduled)}});
      const confirm = value => api("POST",suggestionPath+"/accept",{confirmed_scheduled_at:value});
      for (const invalid of ["2027-02-30T12:00:00Z","2027-01-11T12:00:00",false]) {
        assert.equal((await confirm(invalid)).code,400);
      }
      assert.equal((await confirm(previouslyShown)).code,409);
      assert.equal((await prepare(telegramSession.token,owner.access_token,{confirmed_scheduled_at:previouslyShown})).status,409);
      assert.equal(await db.meeting.count({where:{userId:owner.user.id}}),count);
      assert.equal((await list())[0].proposed_scheduled_at,rescheduled);
      const responses = await Promise.all([rescheduled, "2027-01-11T15:00:00+03:00"].map(confirmed_scheduled_at =>
        prepare(telegramSession.token,owner.access_token,{confirmed_scheduled_at})));
      assert.deepEqual(responses.map(res => res.status),[202,202]);
      const [first,second] = await Promise.all(responses.map(res => res.json()));
      assert.equal(first.meeting_id,second.meeting_id);
      assert.equal(first.briefing_id,second.briefing_id);
      assert.equal(first.history_status,"imported");
      const item = () => db.meeting.findUniqueOrThrow({where:{id:first.meeting_id}});
      assert.equal((await item()).scheduledAt.toISOString(),rescheduled);
      assert.equal(await db.meeting.count({where:{userId:owner.user.id}}),count+1);
      const briefPath = "meetings/"+first.meeting_id+"/briefing";
      let result;
      for (let i=0;i<80;i++) {
        result = (await api("GET",briefPath)).data;
        if (result.status !== "processing") break;
        await new Promise(resolve => setTimeout(resolve,100));
      }
      assert.equal(result.status,"ready",JSON.stringify(result));
      assert.match(prompt.untrusted_material_fragments[0].excerpt,/14 дней/);
      const localEdit = "2027-01-12T12:00:00.000Z";
      await db.meeting.update({where:{id:first.meeting_id},data:{scheduledAt:new Date(localEdit)}});
      assert.equal((await confirm(rescheduled)).code,200);
      assert.equal((await confirm(localEdit)).code,409);
      assert.equal((await confirm(null)).code,409);
      assert.equal((await item()).scheduledAt.toISOString(),localEdit);
      const replay = await (await prepare()).json();
      assert.equal(replay.briefing_id,first.briefing_id);
      assert.equal(replay.status,"ready");
      assert.equal(replay.history_status,"not_connected");
      await store.setSelectedChatIds(telegramSession.sessionId,[]);
      assert.equal((await (await prepare(telegramSession.token)).json()).history_status,"not_selected");
    });
  } finally {
    if (telegramSession) await db.telegramSession.deleteMany({where:{id:telegramSession.sessionId}});
    await db.appUser.deleteMany({where:{id:{in:owners}}});
    await db.telegramBusinessConnection.deleteMany({where:{id:connectionId}});
    await app.close();
  }
});

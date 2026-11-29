require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");

test("background preparation respects the linked session, the user's selection, and event changes during import", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 30000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  Object.assign(process.env, { AUTO_PREPARATION_ENABLED: "false",
    TELEGRAM_SESSION_ENCRYPTION_KEY: randomBytes(32).toString("base64"),
    GOOGLE_TOKEN_ENCRYPTION_KEY: randomBytes(32).toString("base64") });
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { DatabaseService } = require("../dist/database/database.service");
  const { AutoPreparationSources } = require("../dist/meetings/auto-preparation-sources");
  const { MeetingBriefingService } = require("../dist/meetings/meeting-briefing.service");
  const { TelegramSessionStore } = require("../dist/telegram/telegram-session.store");
  const { TelegramClientService } = require("../dist/telegram/telegram-client.service");
  const { GoogleTokenCipher } = require("../dist/google/google-token-cipher");
  const { GoogleProviderService, CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const app = await NestFactory.create(AppModule, { logger:false, abortOnError:false });
  const db = app.get(DatabaseService), sources = app.get(AutoPreparationSources), sessions = app.get(TelegramSessionStore);
  t.mock.method(app.get(MeetingBriefingService), "wake", () => {});
  const userId = randomUUID(), googleSub = randomUUID(), subject = randomUUID(), businessId = randomUUID();
  const sessionIds = [];
  try {
    await app.listen(0, "127.0.0.1");
    await db.appUser.create({ data: { id:userId, name:"Owner" } });
    await db.authIdentity.create({ data:{userId, provider:"telegram", subject,name:"Owner"} });
    await db.googleConnection.create({ data:{userId, googleSub, scopes:[CALENDAR_READ_SCOPE],
      refreshToken:new GoogleTokenCipher().encrypt("synthetic")} });
    async function newSession(id, chats) {
      const s = await sessions.create("synthetic", {id});
      sessionIds.push(s.sessionId);
      await sessions.setSelectedChatIds(s.sessionId, chats);
      return s;
    }
    await newSession(subject, ["11","12"]);
    const chosen = await newSession(subject, ["11"]);
    await newSession("other-" + subject, ["12"]);
    assert.equal(await sessions.latestLinkedSessionId(userId), chosen.sessionId);

    const people = [];
    for (const chat of ["11","12"]) {
      const person = await db.person.create({data:{id:randomUUID(),userId,name:"Person " + chat}});
      people.push(person);
      await db.personIdentity.createMany({data:[
        {userId, provider:"email", externalId:chat+"@example.test", personId:person.id},
        {userId, provider:"telegram", externalId:chat, personId:person.id},
      ]});
    }
    const provider = app.get(GoogleProviderService);
    t.mock.method(provider, "refreshCalendarAccess", async () => ({status:"ready",value:"fixture"}));
    const from = new Date(), to = new Date(+from+1800000);
    const window = {googleSub,from,to};
    let status = "confirmed", selfDeclined = false;
    t.mock.method(provider, "getPrimaryCalendarEvent", async (_access,id) => ({ status:"ready", value:{
      id, status, summary:"Team meeting", start:{dateTime:new Date(+from+600000).toISOString()},
      end:{dateTime:to.toISOString()}, attendees:[...["11","12"].map(c => ({email:c+"@example.test"})),
        { email:"self@example.test",self:true,responseStatus:selfDeclined ? "declined" : "accepted" }],
    }}));
    const reads = [];
    let readHook;
    t.mock.method(app.get(TelegramClientService), "readContactHistory", async (sid, [chat]) => {
      assert.equal(sid,chosen.sessionId);
      reads.push(chat);
      if (readHook) await readHook();
      return new Map([[chat,"History " + chat]]);
    });
    const background = () => sources.calendarEvent(userId,"event-123",window);
    selfDeclined = true;
    await assert.rejects(background, err => err.getStatus() === 409);
    selfDeclined = false;
    await assert.rejects(() => sources.calendarEvent(userId,"event-123",{...window,googleSub:"wrong"}), err=>err.getStatus()===409);
    await assert.rejects(() => sources.calendarEvent(userId,"event-123",{...window,to:from}), err=>err.getStatus()===409);
    assert.equal(await db.meeting.count({where:{userId}}),0);
    const first = await background();
    assert.deepEqual(reads,["11"]);
    assert.equal(first.history_status,"partial");
    await sources.selectedCalendar(userId,{event_id:"event-123",participants:[{email:"11@example.test",person_id:people[0].id}]},chosen.token);
    await sessions.setSelectedChatIds(chosen.sessionId,["11","12"]);
    await db.meetingBriefing.deleteMany({where:{meetingId:first.meeting_id}});
    reads.length=0;
    const second=await background();
    assert.deepEqual(reads,["11"]);
    const row=await db.meetingBriefing.findUniqueOrThrow({where:{id:second.briefing_id}});
    assert.deepEqual(row.calendarScope.people,[people[0].id]);
    readHook=async()=>{status="cancelled";};
    await assert.rejects(background, err=>err.getStatus()===404);

    const meetingId=randomUUID(), suggestionId=randomUUID();
    await db.meeting.create({data:{id:meetingId,userId,title:"Invitation",type:"negotiation",scheduledAt:new Date(+from+600000),goals:[{text:"Plan"}],personId:people[0].id,
      additionalParticipants:{create:{personId:people[1].id,position:0}}}});
    const local=()=>sources.localMeeting(userId,meetingId,from,to);
    readHook=undefined;
    reads.length=0;
    const preparedLocal=await local();
    assert.deepEqual([...reads].sort(),["11","12"]);
    const localRow=await db.meetingBriefing.findUniqueOrThrow({where:{id:preparedLocal.briefing_id}});
    assert.deepEqual(localRow.calendarScope.people,[people[0].id,people[1].id].sort());
    await db.calendarPublication.create({data:{meetingId,userId,googleSub,eventId:"published"}});
    await assert.rejects(local,err=>err.getStatus()===409);
    await db.calendarPublication.delete({where:{meetingId}});
    await db.meeting.update({where:{id:meetingId},data:{scheduledAt:new Date(+to+60000)}});
    await assert.rejects(local,err=>err.getStatus()===409);
    await db.meetingMaterial.deleteMany({where:{meetingId}});
    await db.telegramBusinessConnection.create({data:{id:businessId,telegramSubject:subject,enabled:true,revision:1n}});
    await db.meetingSuggestion.create({data:{id:suggestionId,userId,connectionId:businessId,chatId:"11",messageId:1n,
      messageDate:1n,revision:1n,contactName:"Alice",title:"Invitation",meetingId,acceptedPersonId:people[0].id,status:"accepted"}});
    const telegram=()=>sources.acceptedSuggestion(userId,suggestionId);
    reads.length=0;
    readHook=async()=>{await sessions.setSelectedChatIds(chosen.sessionId,["12"]);};
    const partial=await telegram();
    assert.equal(partial.history_status,"not_selected");
    assert.deepEqual(reads,["11"]);
    assert.equal(await db.meetingMaterial.count({where:{meetingId}}),0);
    await sessions.setSelectedChatIds(chosen.sessionId,["11","12"]);
    readHook=async()=>{await db.telegramBusinessConnection.update({where:{id:businessId},data:{enabled:false}});};
    await assert.rejects(telegram, err=>err.getStatus()===404);
    assert.equal(await db.meetingMaterial.count({where:{meetingId}}),0);
    // The calendar material still exists, but a new automatic briefing may only use active grants.
    await db.telegramSession.updateMany({where:{id:{in:sessionIds}},data:{revokedAt:new Date()}});
    status="confirmed";
    readHook=undefined;
    const claim=randomUUID();
    await db.autoPreparation.create({data:{userId,source:"google",account:googleSub,externalId:"event-123",
      status:"running",claim,expiresAt:to}});
    const loggedOut=await sources.calendarEvent(userId,"event-123",window,claim);
    assert.equal(loggedOut.history_status,"not_connected");
    const scope=await db.meetingBriefing.findUniqueOrThrow({where:{id:loggedOut.briefing_id}});
    assert.deepEqual(scope.calendarScope.telegram,[]);
  } finally {
    await db.appUser.deleteMany({where:{id:userId}});
    await db.telegramBusinessConnection.deleteMany({where:{id:businessId}});
    await db.telegramSession.deleteMany({where:{id:{in:sessionIds}}});
    await app.close();
  }
});

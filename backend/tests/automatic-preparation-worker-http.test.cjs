require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");

test("automatic preparation discovers scheduled drafts and calendar events and consumes accepted invitations", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 45_000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.GOOGLE_TOKEN_ENCRYPTION_KEY = randomBytes(32).toString("base64");
  process.env.AUTO_PREPARATION_LOOKAHEAD_MINUTES = "30";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { GoogleProviderService, CALENDAR_READ_SCOPE } = require("../dist/google/google-provider.service");
  const { GoogleTokenCipher } = require("../dist/google/google-token-cipher");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { AutoPreparationSources } = require("../dist/meetings/auto-preparation-sources");
  const { AutomaticPreparationWorker } = require("../dist/meetings/automatic-preparation.worker");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const worker = app.get(AutomaticPreparationWorker);
  // Exercise the actual timer callbacks deterministically.
  t.mock.method(worker, "onModuleInit", () => {});
  t.mock.method(app.get(OpenRouterService), "complete", async function* () {
    yield { event: "token", data: { text: JSON.stringify({
      key_arguments: [], expected_objections: [], questions: [], red_lines: [],
    }) } };
  });
  const owners = [], connectionId = randomUUID();
  try {
    await app.listen(0, "127.0.0.1");
    const auth = app.get(AuthService), subject = randomUUID();
    const owner = await auth.authenticateIdentity({ provider: "telegram", subject, name: "Preparation owner" });
    owners.push(owner.user.id);
    const other = await auth.authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Other owner" });
    owners.push(other.user.id);
    const userId = owner.user.id;
    const url = await app.getUrl();
    const post = async (path, data) => {
      const res = await fetch(url + "/api/" + path, { method: "POST", headers: {
        Authorization: "Bearer " + owner.access_token, "Content-Type": "application/json",
      }, body: JSON.stringify(data) });
      const body = await res.json();
      assert.ok(res.ok, JSON.stringify(body));
      return body;
    };
    const jobFor = (source, externalId) => db.autoPreparation.findFirstOrThrow({ where: { userId, source, externalId } });
    const due = job => db.autoPreparation.updateMany({ where: {
      userId, source: job.source, account: job.account, externalId: job.externalId,
    }, data: { nextAt: new Date(0) } });
    async function finish(source, externalId) {
      const job = await jobFor(source, externalId);
      assert.equal(job.status, "waiting", JSON.stringify(job));
      let briefing;
      for (let i = 0; i < 120; i++) {
        briefing = await db.meetingBriefing.findUnique({ where: { id: job.briefingId } });
        if (briefing?.status === "ready" || briefing?.status === "failed") break;
        await delay(40);
      }
      assert.equal(briefing?.status, "ready");
      assert.equal(briefing.meetingId, job.meetingId);
      await due(job);
      await worker.processNext();
      assert.equal((await jobFor(source, externalId)).status, "done");
      return briefing;
    }

    const now = Date.now();
    const after = mins => new Date(now + mins * 60_000);
    const local = await post("meetings", {title:"Local plan",goals:["Discuss delivery"],scheduled_at:after(10).toISOString()});
    for (const [status, time] of [["draft", after(-1)], ["draft", after(120)], ["ended", after(10)], ["draft", null]]) {
      await db.meeting.create({ data: { id: randomUUID(), userId, title: "Outside scan", type: "negotiation", goals: local.goals, scheduledAt: time, status } });
    }
    await db.meetingBriefing.create({data:{id:randomUUID(),meetingId:local.id,status:"ready",payload:{}}});
    // Other HTTP suites can leave the shared discovery lease in the future.
    await db.$executeRaw`UPDATE context_scan_schedule SET next_at=clock_timestamp() WHERE id=1`;
    await worker.discover();
    assert.deepEqual((await db.autoPreparation.findMany({where:{userId}})).map(job => job.externalId), [local.id]);
    const localPreparation = t.mock.method(app.get(AutoPreparationSources), "localMeeting");
    await Promise.all([worker.processNext(), worker.processNext()]);
    assert.equal(localPreparation.mock.callCount(), 1);
    const prepared = await finish("local", local.id);
    await due(await jobFor("local",local.id));
    await Promise.all([worker.processNext(),worker.processNext()]);
    assert.equal(localPreparation.mock.callCount(),2);
    assert.equal((await finish("local",local.id)).id,prepared.id);

    const account = randomUUID(), eventId = "automatic-event";
    for (const [id, sub, scopes] of [[userId, account, [CALENDAR_READ_SCOPE]], [other.user.id, randomUUID(), ["openid"]]]) {
      await db.googleConnection.create({ data: { userId:id, googleSub:sub, scopes, refreshToken:new GoogleTokenCipher().encrypt(sub) } });
    }
    const provider = app.get(GoogleProviderService);
    const refreshes = [];
    t.mock.method(provider, "refreshCalendarAccess", async encryptedSub => {
      refreshes.push(encryptedSub);
      return {status:"ready",value:"test-access"};
    });
    const upcoming = { id:eventId, status:"confirmed", summary:"Calendar plan",
      start:{dateTime:after(15).toISOString()},end:{dateTime:after(25).toISOString()} };
    const firstPage = [{...upcoming, id:"tentative",status:"tentative"}, {...upcoming,id:"started",start:{dateTime:after(-2).toISOString()}},
      {...upcoming,id:"all-day",start:{date:"2026-01-01"},end:{date:"2026-01-02"}}, {...upcoming,id:"too-late",start:{dateTime:after(120).toISOString()}}];
    const pages = [];
    let available = true, incomplete = false;
    t.mock.method(provider, "listPrimaryCalendarEvents", async (_access, query) => {
      const token = query.get("pageToken");
      pages.push(token);
      if (!token) return {status:"ready",value:{items:firstPage,nextPageToken:"page-two"}};
      if (incomplete) return {status:"unavailable"};
      return {status:"ready",value:{items:available ? [upcoming] : []}};
    });
    let fetches = 0;
    t.mock.method(provider, "getPrimaryCalendarEvent", async (_access, id) => {
      assert.equal(id, eventId);
      if (++fetches === 1) return {status:"unavailable"};
      return {status:"ready",value:upcoming};
    });
    const rescan = async () => {
      await db.googleConnection.update({where:{userId},data:{nextPreparationScan:new Date(0)}});
      await worker.discover();
    };
    await rescan();
    assert.deepEqual(pages, [null,"page-two"]);
    assert.deepEqual(refreshes, [account,account]);
    assert.deepEqual((await db.autoPreparation.findMany({where:{source:"google",userId:{in:owners}}})).map(job => [job.userId,job.account,job.externalId]),
      [[userId,account,eventId]]);
    await worker.processNext();
    const retry = await jobFor("google",eventId);
    assert.equal(retry.status,"queued");
    assert.equal(retry.attempts,1);
    assert.ok(retry.nextAt > new Date());
    await worker.processNext();
    assert.equal(fetches,1);
    await due(retry);
    await worker.processNext();
    const calendarBrief = await finish("google",eventId);
    await rescan();
    assert.equal((await jobFor("google",eventId)).briefingId,calendarBrief.id);
    assert.equal((await jobFor("google",eventId)).status,"done");
    const callsBeforeReplay = fetches;
    await worker.processNext();
    assert.equal(fetches,callsBeforeReplay);
    available = false;
    incomplete = true;
    await rescan();
    assert.equal((await jobFor("google",eventId)).status,"done");
    incomplete = false;
    await rescan();
    assert.equal((await jobFor("google",eventId)).status,"withdrawn");
    assert.equal(await db.meetingBriefing.findUnique({where:{id:calendarBrief.id}}),null);

    await db.telegramBusinessConnection.create({ data:{id:connectionId, telegramSubject:subject, enabled:true, revision:1n} });
    const suggestion = await db.meetingSuggestion.create({ data:{id:randomUUID(),userId,connectionId,
      chatId:"42", messageId:1n,messageDate:1n,revision:1n,title:"Discuss terms",contactName:"Test contact"} });
    assert.equal(await db.autoPreparation.count({where:{userId,source:"telegram"}}),0);
    const pendingPath = "meeting-suggestions/" + suggestion.id + "/accept";
    const accepted = await post(pendingPath,{});
    assert.deepEqual(await post(pendingPath,{}),accepted);
    assert.equal((await jobFor("telegram",suggestion.id)).status,"queued");
    await worker.processNext();
    assert.equal((await finish("telegram",suggestion.id)).meetingId,accepted.meeting_id);
  } finally {
    try {
      await db.appUser.deleteMany({where:{id:{in:owners}}});
      await db.telegramBusinessConnection.deleteMany({where:{id:connectionId}});
    } finally { await app.close(); }
  }
});

require("reflect-metadata");
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Module, UnauthorizedException } = require("@nestjs/common");
const { NestFactory } = require("@nestjs/core");
const { AuthGuard } = require("../dist/auth/auth.guard");
const { AuthService } = require("../dist/auth/auth.service");
const { RateLimitService } = require("../dist/common/rate-limit.service");
const { AppConfigService } = require("../dist/config/app-config.service");
const { AssistantEventListener } = require("../dist/assistant/assistant-event-listener");
const { MeetingSuggestionsService } = require("../dist/meetings/meeting-suggestions.service");
const { MeetingSuggestionsStreamController } = require("../dist/meetings/meeting-suggestions-stream.controller");

test("suggestion streams deliver scoped snapshots, catch up on reconnect and stop on revocation", { timeout: 15000 }, async () => {
  const auth = new Map([["Bearer alice", "alice"], ["Bearer bob", "bob"]]);
  const suggestions = new Map([["alice", []], ["bob", [{ id: "bob-1" }]]]);
  let aliceReads = 0;
  let unchangedRead;
  const unchanged = new Promise(resolve => { unchangedRead = resolve; });
  let revokeOnRead = false;
  class StreamTestModule {}
  Module({
    controllers: [MeetingSuggestionsStreamController],
    providers: [
      AuthGuard, RateLimitService,
      { provide: AssistantEventListener, useValue: { subscribeSuggestions: () => () => {} } },
      { provide: AppConfigService, useValue: { meetingSuggestionsPollMs: 100 } },
      { provide: AuthService, useValue: { resolve(token) {
        const userId = auth.get(token);
        if (!userId) throw new UnauthorizedException();
        return { userId, sessionId: userId, kind: "user" };
      } } },
      { provide: MeetingSuggestionsService, useValue: { list(userId) {
        if (userId === "alice" && ++aliceReads === 2) unchangedRead();
        if (userId === "alice" && revokeOnRead) auth.delete("Bearer alice");
        return { suggestions: suggestions.get(userId) };
      } } },
    ],
  })(StreamTestModule);
  const app = await NestFactory.create(StreamTestModule, { logger: false });
  const streams = [];
  let closed = false;
  try {
    await app.listen(0, "127.0.0.1");
    const url = (await app.getUrl()) + "/api/meeting-suggestions/stream";
    assert.equal((await fetch(url)).status, 401);
    async function open(user) {
      const controller = new AbortController();
      streams.push(controller);
      const response = await fetch(url, { headers: { Authorization: "Bearer " + user }, signal: controller.signal });
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/event-stream/);
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      return { abort: () => controller.abort(), async next() {
        while (!buffer.includes("\n\n")) {
          const { done, value } = await reader.read();
          if (done) return null;
          buffer += value;
        }
        const end = buffer.indexOf("\n\n");
        const frame = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        assert.match(frame, /^event: suggestions\ndata: /);
        return JSON.parse(frame.slice(frame.indexOf("data: ") + 6)).suggestions;
      } };
    }
    const alice = await open("alice");
    assert.deepEqual(await alice.next(), []);
    const bob = await open("bob");
    assert.deepEqual(await bob.next(), [{ id: "bob-1" }]);
    await unchanged;
    suggestions.set("alice", [{ id: "invitation" }]);
    assert.deepEqual(await alice.next(), [{ id: "invitation" }]);
    alice.abort();
    suggestions.set("alice", []);
    const reconnected = await open("alice");
    assert.deepEqual(await reconnected.next(), []);
    suggestions.set("alice", [{ id: "after-revocation" }]);
    revokeOnRead = true;
    assert.equal(await reconnected.next(), null);
    assert.equal((await fetch(url, { headers: { Authorization: "Bearer alice" } })).status, 401);
    // Closing the application must end a quiet stream before the HTTP server waits for sockets.
    await app.close();
    closed = true;
    assert.equal(await bob.next(), null);
  } finally {
    for (const stream of streams) stream.abort();
    if (!closed) await app.close();
  }
});

test("a suggestion committed on one replica reaches another replica's SSE before the fallback, including grant revocation", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 18000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.ASSISTANT_LISTEN_DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.MEETING_SUGGESTIONS_POLL_MS = "30000";
  const { randomUUID } = require("node:crypto");
  const { AppModule } = require("../dist/app.module");
  const { DatabaseService } = require("../dist/database/database.service");
  const reader = await NestFactory.create(AppModule,{logger:false});
  const writer = await NestFactory.create(AppModule,{logger:false});
  const controller = new AbortController();
  const subject = randomUUID();
  const connectionId = randomUUID();
  let ownerId;
  try {
    await Promise.all([reader.listen(0,"127.0.0.1"),writer.listen(0,"127.0.0.1")]);
    const db = writer.get(DatabaseService);
    const owner = await reader.get(AuthService).authenticateIdentity({provider:"telegram",subject,name:"SSE test"});
    ownerId = owner.user.id;
    await db.telegramBusinessConnection.create({data:{id:connectionId,telegramSubject:subject,enabled:true,revision:1n}});
    // Leave the first periodic reconciliation outside this test's deadline.
    t.mock.method(Math,"random",() => 0.99);
    const response = await fetch((await reader.getUrl()) + "/api/meeting-suggestions/stream",{
      headers:{Authorization:"Bearer " + owner.access_token}, signal:controller.signal,
    });
    assert.equal(response.status,200);
    const stream = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = "";
    async function snapshot() {
      const timer = setTimeout(() => controller.abort(),3000);
      try {
        while (!buffer.includes("\n\n")) {
          const {done,value} = await stream.read();
          if (done) return null;
          buffer += value;
        }
        const end = buffer.indexOf("\n\n");
        const frame = buffer.slice(0,end);
        buffer = buffer.slice(end + 2);
        return JSON.parse(frame.split("\ndata: ")[1]).suggestions.map(row => row.id);
      } finally { clearTimeout(timer); }
    }
    assert.deepEqual(await snapshot(),[]);
    const id = randomUUID();
    await db.meetingSuggestion.create({data:{
      id,userId:ownerId,chatId:"123",connectionId,messageId:1n,messageDate:1n,revision:1n,title:"Invite",contactName:"Contact",
    }});
    assert.deepEqual(await snapshot(),[id]);
    // A duplicate wake rereads the same durable snapshot without sending it twice.
    const inbox = reader.get(MeetingSuggestionsService);
    const list = inbox.list.bind(inbox);
    let confirmRead;
    const reread = new Promise(resolve => { confirmRead = resolve; });
    t.mock.method(inbox, "list", async userId => {
      const result = await list(userId);
      confirmRead();
      return result;
    });
    await db.meetingSuggestion.update({where:{id},data:{title:"Invite"}});
    await reread;
    await db.telegramBusinessConnection.update({where:{id:connectionId},data:{enabled:false}});
    assert.deepEqual(await snapshot(),[]);
    await db.appSession.deleteMany({where:{userId:ownerId}});
    assert.equal(await snapshot(),null);
  } finally {
    controller.abort();
    const db = writer.get(DatabaseService);
    await db.telegramBusinessConnection.deleteMany({where:{id:connectionId}});
    if (ownerId) await db.appUser.deleteMany({where:{id:ownerId}});
    await Promise.all([writer.close(),reader.close()]);
  }
});

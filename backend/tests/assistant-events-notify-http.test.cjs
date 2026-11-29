require("reflect-metadata");
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const { setTimeout: delay } = require("node:timers/promises");
const WebSocket = require("ws");

async function until(predicate, description) {
  const deadline = Date.now() + 5000;
  do {
    const result = predicate();
    if (result) return result;
    await delay(15);
  } while (Date.now() < deadline);
  assert.fail("Timed out waiting for " + description);
}

test("a live socket on another replica receives journal events in order through a PostgreSQL listener restart", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
  timeout: 25000,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.ASSISTANT_LISTEN_DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.ASSISTANT_EVENT_POLL_MS = "30000";
  const { Client } = require("pg");
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { AssistantService } = require("../dist/assistant/assistant.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { RealtimeGateway } = require("../dist/realtime/realtime.gateway");

  // Capture the actual listener started by A. For the reconnection, hold only the
  // LISTEN command so the writer commits while there is definitively no subscription.
  const query = Client.prototype.query;
  let readerPid, writerPid, holdResubscription = false, resubscribing = false;
  let releaseSubscription;
  const gate = new Promise(resolve => { releaseSubscription = resolve; });
  t.mock.method(Client.prototype, "query", function (...args) {
    const sql = typeof args[0] === "string" ? args[0] : args[0]?.text;
    if (/^LISTEN\s+assistant_session_events\b/i.test(sql)) {
      if (!readerPid) readerPid = this.processID;
      else if (!writerPid) writerPid = this.processID;
      if (holdResubscription && this.processID !== readerPid && this.processID !== writerPid) {
        resubscribing = true;
        return gate.then(() => query.apply(this, args));
      }
    }
    return query.apply(this,args);
  });

  const reader = await NestFactory.create(AppModule, { logger: false });
  let writer, socket, userId;
  try {
    await reader.listen(0, "127.0.0.1");
    reader.get(RealtimeGateway).attach(reader.getHttpServer());
    const owner = await reader.get(AuthService).authenticateIdentity({
      provider: "telegram", subject: randomUUID(), name: "Replica fixture",
    });
    userId = owner.user.id;
    const session = await reader.get(AssistantService).create(userId);
    const messages = [];
    // A deterministic 29.7-second first fallback cannot mask a lost wake in this 25-second test.
    const jitter = t.mock.method(Math,"random",() => 0.99);
    socket = new WebSocket((await reader.getUrl()).replace("http","ws") + "/api/assistant/live");
    socket.on("message", raw => messages.push(JSON.parse(raw.toString())));
    await once(socket, "open");
    socket.send(JSON.stringify({type:"session.start",session_id:session.id,access_token:owner.access_token}));
    await until(() => messages.some(m => m.type === "session.resumed"), "initial replay");
    jitter.mock.restore();
    const eventIds = () => messages.filter(m => Number.isSafeInteger(m.event_id)).map(m => m.event_id);

    await until(() => readerPid, "reader subscription before starting the writer replica");
    writer = await NestFactory.create(AppModule, { logger: false });
    await writer.listen(0, "127.0.0.1");
    await until(() => writerPid, "the writer replica's dedicated listener");
    const service = writer.get(AssistantService);
    const write = name => service.recordActionQueued(session.id, "next_hint", name);
    const first = await Promise.all([write("first"),write("second")]);
    const expected = first.map(e => e.event_id).sort((a,b) => a-b);
    await until(() => eventIds().length >= expected.length, "remote events before the 30-second fallback");
    assert.deepEqual(eventIds(),expected);

    const db = writer.get(DatabaseService);
    assert.ok(Number.isInteger(readerPid), "the reader subscribed on its dedicated pg connection");
    holdResubscription = true;
    const killed = await db.query(`SELECT pg_terminate_backend(pid) AS terminated FROM pg_stat_activity
      WHERE pid=$1::int AND datname=current_database() AND application_name='assistant-event-listener'`, [readerPid]);
    assert.deepEqual(killed.rows, [{terminated:true}]);
    await until(() => resubscribing, "the reader's replacement LISTEN");
    expected.push((await write("during-outage")).event_id);
    assert.deepEqual(eventIds(), expected.slice(0,-1));
    holdResubscription = false;
    releaseSubscription();
    await until(() => eventIds().includes(expected.at(-1)), "journal recovery without another notification");

    expected.push((await write("after-recovery")).event_id);
    await until(() => eventIds().includes(expected.at(-1)), "live delivery after reconnect");
    assert.deepEqual(eventIds(),expected);
  } finally {
    releaseSubscription();
    socket?.terminate();
    if (userId) await reader.get(DatabaseService).appUser.deleteMany({where:{id:userId}});
    await writer?.close();
    await reader.close();
  }
});

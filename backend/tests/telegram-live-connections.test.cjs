require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");
require("tsx/cjs");
const { isolateTelegramWorkerDatabase } = require("./telegram-worker-database.ts");
const databaseUrl = isolateTelegramWorkerDatabase();
const { Api } = require("teleproto");
const bigInt = require("big-integer");
const { DatabaseService } = require("../dist/database/database.service");
const { TelegramLiveConnections } = require("../dist/telegram/telegram-live-connections");
const { TelegramLiveInbox } = require("../dist/telegram/telegram-live-inbox");
const { TelegramSessionStore } = require("../dist/telegram/telegram-session.store");

test(
  "replicas isolate Telegram sessions, accept push during FloodWait, and fence replay after takeover",
  {
    skip: !databaseUrl,
  },
  async (t) => {
    const db = new DatabaseService({ datasourceUrl: databaseUrl });
    const inbox = new TelegramLiveInbox(db, { telegramInvitationMode: "rules" });
    const accounts = [];
    const sockets = new Map();
    const workers = [];
    const store = Object.create(TelegramSessionStore.prototype);
    store.database = db;
    store.getById = async (id) => ({ telegramSession: id, user: { id } });
    function worker() {
      const live = new TelegramLiveConnections(db, store, inbox);
      live.capacity = 1;
      t.mock.method(live, "createTransport", (id) => {
        const socket = {
          connected: false,
          addEventHandler(handler, builder) {
            if (builder instanceof require("teleproto/events/MessageRead").MessageRead) this.read = handler;
            else this.receive = handler;
          },
          async connect() {
            this.connected = true;
          },
          async invoke() {},
          async destroy() {
            this.connected = false;
          },
        };
        sockets.set(id, socket);
        return socket;
      });
      workers.push(live);
      return live;
    }
    function message(id, body) {
      return {
        message: new Api.Message({
          id,
          peerId: new Api.PeerChat({ chatId: bigInt(1234) }),
          date: Math.floor(Date.now() / 1000),
          message: body,
        }),
      };
    }
    async function settle(live) {
      await Promise.all([...live.slots.values()].map((s) => s.connecting));
      assert.equal(live.ownedTokens.length, 1);
      return [...live.slots.values()][0];
    }
    try {
      for (let i = 0; i < 2; i++) {
        const user = randomUUID(),
          session = randomUUID(),
          subject = String(randomBytes(5).readUIntBE(0, 5));
        await db.appUser.create({ data: { id: user, name: "Fixture", personalTelegramEnabled: true } });
        accounts.push(user);
        await db.authIdentity.create({
          data: { userId: user, provider: "telegram", subject, name: "Fixture" },
        });
        await db.telegramSession.create({
          data: {
            id: session,
            ownerId: user,
            telegramUser: { id: subject },
            tokenHash: randomBytes(32),
            sessionCiphertext: Buffer.alloc(1),
            sessionIv: Buffer.alloc(12),
            sessionAuthTag: Buffer.alloc(16),
          },
        });
        await db.telegramSelectedChat.create({ data: { sessionId: session, chatId: "-1234" } });
        await db.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,title,peer,high_id)
        VALUES(${session}::uuid,'-1234','Group','{"kind":"chat","id":"1234"}',5)`;
      }
      const a = worker(),
        b = worker();
      await Promise.all([a.reconcile(), b.reconcile()]);
      const [one, two] = await Promise.all([settle(a), settle(b)]);
      assert.notEqual(one.id, two.id);
      const before = sockets.get(one.id);
      await assert.rejects(
        a.run(one.id, async () => {
          throw Object.assign(Error("FLOOD_WAIT"), { seconds: 60 });
        }),
      );
      await assert.rejects(
        a.run(one.id, async () => assert.fail("rate-limited RPC dispatched")),
        /rate limit/,
      );
      await assert.rejects(a.run(one.id,async()=>assert.fail("cooldown ignored"),true),
        error=>error.getStatus()===429 && error.getResponse().retry_after_seconds>30);
      assert.equal(await b.run(two.id, async () => "ready"), "ready");
      await Promise.all([
        before.receive(message(7, "first")),
        before.receive(message(7, "first")),
        sockets.get(two.id).receive(message(7, "second")),
      ]);
      const saved = () => db.$queryRaw`SELECT session_id,body FROM telegram_group_notification_messages
      WHERE session_id IN (${one.id}::uuid,${two.id}::uuid) ORDER BY body`;
      assert.deepEqual(await saved(), [
        { session_id: one.id, body: "first" },
        { session_id: two.id, body: "second" },
      ]);
      const session = await db.telegramSession.findUniqueOrThrow({ where: { id: one.id } });
      const user = session.ownerId,
        personId = randomUUID(),
        chat = "78910";
      await db.person.create({ data: { id: personId, userId: user, name: "Contact" } });
      await db.personIdentity.create({
        data: { userId: user, personId, provider: "telegram", externalId: chat },
      });
      await db.telegramSelectedChat.create({ data: { sessionId: one.id, chatId: chat } });
      await db.telegramContextCursor.updateMany({
        where: { userId: user, sessionId: one.id, chatId: chat },
        data: { checked: true, highId: 5, accessHash: "123" },
      });
      const dm = {
        message: new Api.Message({
          id: 9,
          peerId: new Api.PeerUser({ userId: bigInt(chat) }),
          message: "private",
          date: Math.floor(Date.now() / 1000),
        }),
      };
      await Promise.all([before.receive(dm), before.receive(dm), sockets.get(two.id).receive(dm)]);
      const dmSources = await db.$queryRaw`SELECT user_id FROM telegram_reply_notification_sources
        WHERE person_id=${personId}::uuid AND message_id=9`;
      assert.deepEqual(dmSources, [{ user_id: user }]);
      const visible = async () => (await db.$queryRaw`SELECT message_id FROM telegram_reply_notification_sources
        WHERE user_id=${user}::uuid AND NOT dismissed ORDER BY message_id`).map(row => row.message_id);
      assert.deepEqual(await visible(), [7,9]);
      const {GlassesNotificationsController} = require("../dist/telegram/glasses-notifications.controller");
      const {firstValueFrom, take, toArray} = require("rxjs");
      const {GlassesPreferencesService} = require("../dist/notifications/glasses-preferences.service");
      const preferences = new GlassesPreferencesService(db);
      const forUser = userId => new GlassesNotificationsController({resolve:async () => ({userId})},db,store,undefined,undefined,undefined,undefined,preferences);
      const controller = forUser(user);
      const request = {headers:{},auth:{userId:user}};
      const stream = () => controller.stream(request,new Date(Date.now()-60000).toISOString(),"1","1");
      const events = await firstValueFrom(stream().pipe(take(3),toArray()));
      assert.deepEqual(events.map(event => event.type),["telegram.inbox","telegram.message","telegram.message"]);
      assert.deepEqual(events[0].data.ids,[events[1].data.id,events[2].data.id].sort());
      assert.deepEqual(events.slice(1).map(event => event.data.alert),[false,false]);
      assert.deepEqual(events[0].data.alertEligibleIds, events[0].data.ids);
      await preferences.update(user,{telegramChatIds:[]});
      const filtered = await firstValueFrom(stream().pipe(take(3),toArray()));
      assert.deepEqual(filtered[0].data.ids,events[0].data.ids);
      assert.deepEqual(filtered[0].data.alertEligibleIds,[]);
      assert.ok(filtered.slice(1).every(event => !event.data.alertEligible));
      const legacy = await firstValueFrom(controller.stream(request,new Date(Date.now()-60000).toISOString(),"1"));
      assert.deepEqual(legacy.data.ids,[]);
      const future = await firstValueFrom(controller.stream(request,new Date(Date.now()+60000).toISOString(),"1"));
      assert.deepEqual(future.data,{ids:[],connected:true,alertEligibleIds:[],notificationsEnabled:true});
      const unlinked = forUser(randomUUID());
      assert.deepEqual((await firstValueFrom(unlinked.stream(request,new Date().toISOString(),"1"))).data,{ids:[],connected:false,alertEligibleIds:[],notificationsEnabled:true});
      await before.read({inbox:false,chatId:bigInt(chat),maxId:9});
      assert.deepEqual(await visible(), [7,9]);
      const reply = new Api.Message({...dm.message, id:10, peerId:dm.message.peerId, date:dm.message.date,
        message:"Answered elsewhere", out:true, replyTo:new Api.MessageReplyHeader({replyToMsgId:9})});
      await before.receive({message:reply});
      assert.deepEqual(await visible(), [7]);
      await before.read({inbox:true,chatId:bigInt(-1234),maxId:7});
      assert.deepEqual(await visible(), []);
      const otherUser = (await db.telegramSession.findUniqueOrThrow({where:{id:two.id}})).ownerId;
      assert.equal((await db.$queryRaw`SELECT FROM telegram_reply_notification_sources WHERE user_id=${otherUser}::uuid AND message_id=7`).length,1);
      assert.deepEqual((await firstValueFrom(stream())).data.ids,[]);
      let dialogRequests = 0;
      const peer = new Api.InputPeerChat({chatId:bigInt(1234)});
      const remote = {invoke:async request => {
        assert.ok(request instanceof Api.messages.GetPeerDialogs);
        dialogRequests++;
        return {dialogs:[new Api.Dialog({peer:message(7,"").message.peerId,readInboxMaxId:7})]};
      }};
      await inbox.reconcileRead(remote,two.id,two.token,"-1234",peer);
      await inbox.reconcileRead(remote,two.id,two.token,"-1234",peer);
      assert.equal(dialogRequests,1);
      assert.equal((await db.$queryRaw`SELECT FROM telegram_reply_notification_sources WHERE user_id=${otherUser}::uuid AND message_id=7`).length,0);
      await Promise.all([a.reconcile(), b.reconcile()]);
      await Promise.all([a.reconcile(), b.reconcile()]);
      assert.deepEqual(a.ownedTokens, [one.token]);
      await db.$executeRaw`UPDATE telegram_sessions SET live_rpc_after=now()+interval '200 milliseconds'
        WHERE id=${one.id}::uuid`;
      assert.equal(await a.run(one.id, async () => "resumed",true),"resumed");
      await b.onModuleDestroy();
      await db.$executeRaw`UPDATE telegram_personal_invitation_cursors SET next_at=now()+interval '1 hour'
      WHERE session_id=${two.id}::uuid`;
      const c = worker();
      await c.reconcile();
      const replacement = await settle(c);
      assert.equal(replacement.id, two.id);
      assert.notEqual(replacement.token, two.token);
      const [cursor] =
        await db.$queryRaw`SELECT high_id,next_at<=now() AS due FROM telegram_personal_invitation_cursors
      WHERE session_id=${two.id}::uuid`;
      assert.deepEqual(cursor, { high_id: 5, due: true });
      await inbox.receive(two.id, two.token, message(8, "stale").message);
      await sockets.get(two.id).receive(message(7, "duplicate"));
      assert.equal((await saved()).length, 2);
      await sockets.get(two.id).receive(message(8, "new owner"));
      assert.equal((await saved()).length, 3);
      const currentSocket = sockets.get(two.id);
      currentSocket.connected = false;
      await c.reconcile();
      await replacement.closing;
      const [backoff] = await db.$queryRaw`SELECT live_failures,live_next_at>now() AS deferred
        FROM telegram_sessions WHERE id=${two.id}::uuid`;
      assert.deepEqual(backoff, { live_failures: 1, deferred: true });
      await c.reconcile();
      assert.equal(c.slots.size, 0);
      await db.telegramSelectedChat.deleteMany({ where: { sessionId: two.id } });
      await sockets.get(two.id).receive(message(9, "revoked"));
      assert.ok(!(await saved()).some((row) => row.body === "revoked"));
      const shared = message(21, "https://example.org/slides");
      shared.message.media = new Api.MessageMediaWebPage({webpage:new Api.WebPage({
        url:"https://example.org/slides",title:"Demo presentation",description:"Project overview"
      })});
      await before.receive(shared);
      const question = message(22, "Thoughts?");
      question.message.replyTo = new Api.MessageReplyHeader({replyToMsgId:21});
      await before.receive(question);
      const [reference] = await db.$queryRaw`SELECT child.reply_to_id, parent.link_preview
        FROM telegram_group_notification_messages child JOIN telegram_group_notification_messages parent
        ON parent.grant_id=child.grant_id AND parent.message_id=child.reply_to_id
        WHERE child.session_id=${one.id}::uuid AND child.message_id=22`;
      assert.deepEqual(reference,{reply_to_id:21,link_preview:"https://example.org/slides\nDemo presentation\nProject overview"});
    } finally {
      await Promise.all(workers.map((w) => w.onModuleDestroy()));
      await db.appUser.deleteMany({ where: { id: { in: accounts } } });
      await db.$disconnect();
    }
  },
);

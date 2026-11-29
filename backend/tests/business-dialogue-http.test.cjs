require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomInt, randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("Telegram dialogue suggestions follow one chat, can be withdrawn, and need explicit acceptance", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 30000,
}, async (t) => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.TELEGRAM_BUSINESS_WEBHOOK_SECRET = randomUUID();
  process.env.TELEGRAM_INVITATION_MODE = "llm";
  process.env.TELEGRAM_INVITATION_CONTEXT_MINUTES = "5";
  process.env.TELEGRAM_INVITATION_CONTEXT_MESSAGES = "8";
  process.env.OPENROUTER_API_KEY = "test-key";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { TelegramInvitationClassifier } = require("../dist/telegram/telegram-invitation-classifier");
  const app = await NestFactory.create(AppModule, { logger: false });
  const db = app.get(DatabaseService);
  const connectionId = randomUUID();
  const secondConnection = randomUUID();
  const ownerTg = randomInt(100000, 100000000);
  const irina = { type: "private", id: ownerTg + 1, first_name: "Ирина" };
  const nikita = { type: "private", id: ownerTg + 2, first_name: "Никита" };
  const title = "Созвон с Ириной";
  const none = { action: "none", anchorId: null, title: "" };
  const windows = new Map();
  let failOnce = true;
  let voiceAnalysisAttempts = 0;
  let onStarted, release;
  const inFlight = new Promise(resolve => { onStarted = resolve; });
  const blocked = new Promise(resolve => { release = resolve; });
  const calls = t.mock.method(app.get(TelegramInvitationClassifier), "classify", async (messages, triggerId, timeZone) => {
    windows.set(triggerId, messages.map(({ id, speaker, text }) => ({ id, speaker, text })));
    if (triggerId === 42 && messages.some(m => m.id === 41) && messages.at(-1)?.text === "Да, готов") {
      if (++voiceAnalysisAttempts === 1) return null;
      return { action: "suggest", anchorId: 41, title: "Созвон через 15 минут", evidenceIds: [41,42],
        scheduledAt: new Date((messages.find(m => m.id === 41).sentAt + 900) * 1000) };
    }
    if (triggerId === 12) {
      assert.equal(timeZone, "UTC");
      const origin = messages.find(m => m.id === 11).sentAt;
      const day = new Date((origin + 86400) * 1000).toISOString().slice(0,10);
      return {action:"suggest", anchorId:10, title, evidenceIds:[10,11,12], scheduledAt:new Date(day + "T15:00:00Z")};
    }
    if (triggerId === 13) return { action: "suggest", anchorId: 10, title: "Созвон завтра в четыре", evidenceIds: [10,13], scheduledAt: null };
    if (triggerId === 14) return { action: "withdraw", anchorId: 10, title: "" };
    if (triggerId === 21) return { action: "suggest", anchorId: 21, title: "Другая встреча" };
    if (triggerId === 30) {
      onStarted();
      await blocked;
      return { action: "suggest", anchorId: 30, title: "Поздний ответ" };
    }
    if (triggerId === 32) {
      if (failOnce) { failOnce = false; return null; }
      const trigger = messages.find(m => m.id === 32);
      if (trigger.text === "Встречи не будет") return {action:"withdraw", anchorId:32, title:"", evidenceIds:[32]};
      const day = new Date((trigger.sentAt + 86400) * 1000).toISOString().slice(0,10);
      return {action:"suggest", anchorId:32, title:trigger.text, evidenceIds:[32], scheduledAt:new Date(day + "T15:00:00Z")};
    }
    return none;
  });
  let account, other;
  try {
    await app.listen(0, "127.0.0.1");
    const base = (await app.getUrl()) + "/api/";
    account = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: String(ownerTg), name: "Owner" });
    await db.$executeRaw`UPDATE app_users SET preferences=preferences || '{"time_zone":"UTC"}'::jsonb WHERE id=${account.user.id}::uuid`;
    async function webhook(update_id, event, status = 200) {
      const res = await fetch(base + "telegram/business/webhook", {
        method: "POST", headers: { "Content-Type": "application/json", "X-Telegram-Bot-Api-Secret-Token": process.env.TELEGRAM_BUSINESS_WEBHOOK_SECRET },
        body: JSON.stringify({ update_id, ...event }),
      });
      assert.equal(res.status, status, await res.text());
    }
    const connect = (revision, is_enabled) => webhook(revision, { business_connection: { id: connectionId, user: { id: ownerTg }, is_enabled } });
    const date = Math.floor(Date.now() / 1000);
    const message = (chat, message_id, text, from = chat.id) => ({ business_message: {
      business_connection_id: connectionId, chat, message_id, text, date, from: { id: from },
    } });
    const auth = { Authorization: "Bearer " + account.access_token };
    async function list(token = account.access_token) {
      const res = await fetch(base + "meeting-suggestions", { headers: { Authorization: "Bearer " + token } });
      assert.equal(res.status, 200);
      return (await res.json()).suggestions;
    }
    const meetingCount = () => db.meeting.count({ where: { userId: account.user.id } });
    await connect(1, true);
    await webhook(2, message(irina, 10, "Созвонимся?"));
    // Telegram edited the wording today. “Tomorrow” still refers to the date the original was sent.
    const dayMessage = message(irina, 11, "Завтра в 15:00?", ownerTg).business_message;
    await webhook(3, { edited_business_message: { ...dayMessage, date: date - 86400, edit_date: date } });
    await webhook(4, message(nikita, 20, "Мой вопрос про встречу"));
    assert.deepEqual(await list(), []);
    await webhook(5, message(irina, 12, "Да"));
    assert.deepEqual(windows.get(12), [
      { id: 10, speaker: "contact", text: "Созвонимся?" },
      { id: 11, speaker: "owner", text: "Завтра в 15:00?" },
      { id: 12, speaker: "contact", text: "Да" },
    ]);
    const [suggestion] = await list();
    assert.equal(suggestion.title, title);
    const originalDay = new Date(date * 1000).toISOString().slice(0,10);
    assert.equal(suggestion.proposed_scheduled_at, originalDay + "T15:00:00.000Z");
    assert.equal(suggestion.contact_name, "Ирина");
    assert.equal(await meetingCount(), 0);
    const countBeforeReplay = calls.mock.callCount();
    await webhook(5, message(irina, 12, "Да"));
    assert.equal(calls.mock.callCount(), countBeforeReplay);
    await webhook(6, message(irina, 13, "Лучше в четыре", ownerTg));
    assert.deepEqual((await list()).map(s => [s.id, s.title]), [[suggestion.id, "Созвон завтра в четыре"]]);
    assert.equal((await list())[0].proposed_scheduled_at, null);
    await webhook(7, message(nikita, 21, "Встречаемся в пятницу?"));
    assert.deepEqual(windows.get(21).map(m => m.id), [20, 21]);
    await webhook(8, message(irina, 14, "Отбой, не получится"));
    await webhook(5, message(irina, 12, "Да"));
    const remaining = await list();
    assert.deepEqual(remaining.map(s => s.contact_name), ["Никита"]);
    assert.equal(await meetingCount(), 0);
    const accepted = await fetch(base + "meeting-suggestions/" + remaining[0].id + "/accept", { method: "POST", headers: auth });
    assert.equal(accepted.status, 200);
    assert.ok((await accepted.json()).meeting_id);
    assert.equal(await meetingCount(), 1);
    assert.deepEqual(await list(), []);

    // Accepting a meeting keeps its record even when Telegram deletes the message that originated it.
    await webhook(9, { deleted_business_messages: { business_connection_id: connectionId, chat: nikita, message_ids: [21] } });
    const callsAfterAcceptedDeletion = calls.mock.callCount();
    await webhook(7, message(nikita, 21, "Встречаемся в пятницу?"));
    assert.equal(calls.mock.callCount(), callsAfterAcceptedDeletion);
    await webhook(10, message(nikita, 22, "Уточняю другой вопрос"));
    assert.ok(windows.get(22).every(m => m.id !== 21 && m.text !== "Встречаемся в пятницу?"));
    assert.deepEqual(await list(), []);
    assert.equal(await meetingCount(), 1);

    // A completed provider request must not restore an invitation after disconnection, including after reconnect.
    const lateUpdate = webhook(11, message(irina, 30, "Давай созвонимся вечером"));
    try {
      await Promise.race([inFlight, lateUpdate.then(() => assert.fail("Expected in-flight classification"))]);
      await connect(12, false);
    } finally { release(); }
    await lateUpdate;
    await connect(13, true);
    const callsAfterReconnect = calls.mock.callCount();
    await webhook(2, message(irina, 10, "Созвонимся?"));
    await webhook(11, message(irina, 30, "Давай созвонимся вечером"));
    assert.equal(calls.mock.callCount(), callsAfterReconnect);
    assert.deepEqual(await list(), []);
    await webhook(14, message(irina, 31, "Поговорим о встрече?"));
    assert.deepEqual(windows.get(31).map(m => m.id), [31]);
    const retriedInvitation = "Давай созвонимся завтра в 15:00?";
    await webhook(15, message(irina, 32, retriedInvitation), 503);
    assert.deepEqual(await list(), []);
    await webhook(15, message(irina, 32, retriedInvitation));
    const [retried] = await list();
    assert.equal(retried.title, retriedInvitation);
    const nextDay = new Date((date + 86400) * 1000).toISOString().slice(0,10);
    assert.equal(retried.proposed_scheduled_at, nextDay + "T15:00:00.000Z");
    assert.equal(await meetingCount(), 1);

    await t.test("owners sharing a contact and Telegram message ID see independent contexts", async () => {
      const secondSubject = ownerTg + 3;
      other = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: String(secondSubject), name: "Second owner" });
      await webhook(16, { business_connection: { id: secondConnection, user: { id: secondSubject }, is_enabled: true } });
      const secondMessage = message(irina, 32, "Давай назначим встречу в четверг");
      secondMessage.business_message.business_connection_id = secondConnection;
      await webhook(17, secondMessage);
      assert.deepEqual(windows.get(32), [{ id: 32, speaker: "contact", text: secondMessage.business_message.text }]);
      assert.deepEqual((await list(other.access_token)).map(s => s.title), [secondMessage.business_message.text]);
      assert.deepEqual((await list()).map(s => s.title), [retriedInvitation]);
    });

    await t.test("edited, deleted and expired text stays out of subsequent model requests", async () => {
      const current = message(irina, 32, "Встречи не будет").business_message;
      await webhook(18, { edited_business_message: { ...current, edit_date: date + 1 } });
      await webhook(15, message(irina, 32, retriedInvitation));
      assert.deepEqual(await list(), []);
      await webhook(19, message(irina, 33, "Проверим расписание?"));
      assert.ok(windows.get(33).every(m => m.text !== retriedInvitation));
      const expiredRows = await db.$executeRaw`
        UPDATE telegram_invitation_messages SET expires_at=now() - interval '1 minute'
        WHERE user_id=${account.user.id}::uuid AND connection_id=${connectionId} AND chat_id=${String(irina.id)} AND message_id=33`;
      assert.equal(expiredRows, 1);

      await webhook(21, { deleted_business_messages: { business_connection_id: connectionId, chat: irina, message_ids: [34] } });
      await webhook(20, message(irina, 34, "Давай созвонимся завтра в 15:00?"));
      const expired = message(irina, 35, "Записано за пределами окна");
      expired.business_message.date = date - 600;
      await webhook(22, expired);
      assert.equal(windows.has(35), false);
      await webhook(23, message(irina, 36, "Что обсудим?"));
      assert.ok(windows.get(36).every(m => ![33, 34, 35].includes(m.id) && m.text !== retriedInvitation));
      const edge = "🍋\u0000" + "a".repeat(596) + "🍋";
      await webhook(24, message(irina, 37, edge));
      assert.equal(windows.get(37).at(-1).text, "🍋\uFFFD" + "a".repeat(596) + "\uFFFD");
      assert.deepEqual(await list(), []);
      assert.equal(await meetingCount(), 1);
    });
    await t.test("voice acceptance uses the original chat and time, skips forwards and replays safely", async () => {
      const token = process.env.TELEGRAM_BOT_TOKEN;
      process.env.TELEGRAM_BOT_TOKEN = "test-token";
      const speech = app.get(require("../dist/telegram/telegram-invitation-voice.service").TelegramInvitationVoiceService);
      const audio = Buffer.from("test-voice");
      let downloads = 0;
      let attempts = 0;
      let duringDownload;
      const fetchOriginal = globalThis.fetch;
      const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
        if (String(url) === "https://api.telegram.org/bottest-token/getFile") {
          assert.deepEqual(JSON.parse(init.body), { file_id: "file_42" });
          return Response.json({ ok: true, result: { file_path: "voice/file_42.oga" } });
        }
        if (String(url) === "https://api.telegram.org/file/bottest-token/voice/file_42.oga") {
          downloads++;
          await duringDownload?.();
          return new Response(audio);
        }
        return fetchOriginal(url, init);
      });
      const stt = t.mock.method(speech, "transcribe", async data => {
        assert.deepEqual(data, audio);
        if (++attempts === 1) throw new Error("transient STT failure");
        return "Да, готов";
      });
      try {
        await webhook(25, message(nikita, 41, "Созвонимся через 15 минут?", ownerTg));
        const voice = { ...message(nikita, 42, undefined).business_message,
          voice: { file_id: "file_42", duration: 2, file_size: audio.length } };
        await webhook(26, { business_message: { ...voice, forward_origin: { type: "user" } } });
        await webhook(26, { business_message: { ...voice, has_protected_content: true } });
        assert.equal(downloads, 0);
        duringDownload = async () => {
          duringDownload = undefined;
          await db.$executeRaw`UPDATE telegram_invitation_messages SET claimed_at=now()-interval '75 seconds'
            WHERE user_id=${account.user.id}::uuid AND connection_id=${connectionId} AND message_id=42`;
          await webhook(27, { business_message: voice }, 503);
          assert.equal(downloads, 1, "a slow STT request keeps its lease");
        };
        await webhook(27, { business_message: voice }, 503); // STT unavailable
        await webhook(27, { business_message: voice }, 503); // classifier unavailable
        await webhook(27, { business_message: voice });
        await webhook(27, { business_message: voice });
        assert.equal(downloads, 2);
        assert.deepEqual(windows.get(42).slice(-2), [
          { id: 41, speaker: "owner", text: "Созвонимся через 15 минут?" },
          { id: 42, speaker: "contact", text: "Да, готов" },
        ]);
        const [suggestion] = await list();
        assert.equal(suggestion.title, "Созвон через 15 минут");
        assert.equal(suggestion.proposed_scheduled_at, new Date((date + 900) * 1000).toISOString());
        duringDownload = () => connect(29, false);
        await webhook(28, { business_message: { ...voice, message_id: 43 } });
        assert.equal(attempts, 2, "a revoked grant must stop STT after download");
      } finally {
        stt.mock.restore();
        fetchMock.mock.restore();
        if (token === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
        else process.env.TELEGRAM_BOT_TOKEN = token;
      }
    });
  } finally {
    release();
    try {
      const users = [account, other].filter(Boolean).map(login => login.user.id);
      await db.appUser.deleteMany({ where: { id: { in: users } } });
      await db.telegramBusinessConnection.deleteMany({ where: { id: { in: [connectionId, secondConnection] } } });
    } finally { await app.close(); }
  }
});

import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import bigInt from "big-integer";
import { Api, TelegramClient } from "teleproto";
import { ForbiddenException, ConflictException, NotFoundException } from "@nestjs/common";
import { DatabaseService } from "../src/database/database.service";
import { TelegramClientService } from "../src/telegram/telegram-client.service";
import { TelegramMeetingService } from "../src/telegram/telegram-meeting.service";
import { pruneTelegramHistory } from "../src/telegram/telegram-meeting-cleanup";
import { TelegramSessionStore } from "../src/telegram/telegram-session.store";
import { TelegramController } from "../src/telegram/telegram.controller";
import { RateLimitService } from "../src/common/rate-limit.service";
import { AppConfigService } from "../src/config/app-config.service";

test("a suggestion proceeds after its history deadline and discards late Telegram results", async () => {
  let transactions = 0;
  const db = { $transaction: async () => {
    transactions++;
    return [{ contactId: "11" }];
  } } as unknown as DatabaseService;
  let finish!: (result: Map<string, string>) => void;
  const telegram = { readContactHistory: () => new Promise<Map<string, string>>(resolve => { finish = resolve; }) } as unknown as TelegramClientService;
  const service = new TelegramMeetingService(db, telegram, { telegramSuggestionHistoryTimeoutMs: 15 } as AppConfigService);
  assert.equal(await service.importSuggestionHistory("user", "session", "meeting", "person", "11"), "unavailable");
  finish(new Map([["11", "Late text"]]));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(transactions, 1);
});

test("approved private dialogs outside the address book can supply history while foreign and group peers cannot", async () => {
  const alice = new Api.User({ id: bigInt(122), firstName: "Алиса", contact: true });
  const contacts = [alice, new Api.User({ id: bigInt(124), contact: true, self: true }),
    new Api.User({ id: bigInt(125), contact: true, deleted: true }), new Api.User({ id: bigInt(126), contact: true, bot: true }),
    new Api.User({ id: bigInt(127) })];
  const peer = new Api.PeerUser({ userId: bigInt(123) });
  const inputPeer = new Api.InputPeerUser({ userId: peer.userId, accessHash: bigInt(8282) });
  const messages = [
    new Api.Message({ id: 4, peerId: peer, date: 4, message: "Ответ", out: true }),
    new Api.Message({ id: 3, peerId: new Api.PeerUser({ userId: bigInt(128) }), date: 3, message: "foreign" }),
    new Api.Message({ id: 2, peerId: new Api.PeerChannel({ channelId: alice.id }), date: 2, message: "group" }),
    new Api.Message({ id: 1, peerId: peer, date: 1, message: "Вопрос" }),
    new Api.Message({ id: 5, peerId: peer, date: 1, message: "x".repeat(20_000) }),
  ];
  let selected = ["123"], calls = 0;
  const sessions = { getSelectedChatIds: async () => selected, recalledDialogs:async () => [], rememberDialogs:async () => {} } as unknown as TelegramSessionStore;
  const transport = {
    getContacts: async () => contacts,
    getDialogs: async () => [
      { id: bigInt(123), inputEntity: inputPeer, isUser: true, dialog: { topMessage: 4 } },
      { id: bigInt(127), inputEntity: new Api.InputPeerChannel({channelId: bigInt(127), accessHash: bigInt(1)}), isUser: true, dialog: {topMessage: 1} },
      { id: bigInt(128), inputEntity: inputPeer, isUser: true, dialog: { topMessage: 1 } },
    ],
    getMessages: async (user: Api.InputPeerUser, options: object) => {
      assert.equal(user, inputPeer);
      assert.deepEqual(options, { limit: 30 });
      calls++;
      return messages;
    },
  };
  const client = new TelegramClientService(sessions);
  Object.assign(client, { authorizedSession: async () => ({ client: transport }) });
  assert.deepEqual(await client.listPersonalContacts("session"), [{ id: "122", name: "Алиса" }]);
  selected = ["127", "128"];
  await assert.rejects(client.readContactHistory("session", ["127"]), ForbiddenException);
  await assert.rejects(client.readContactHistory("session", ["128"]), ForbiddenException);
  selected = [];
  await assert.rejects(client.readContactHistory("session", ["123"]), ForbiddenException);
  assert.equal(calls, 0);
  selected = ["123"];
  const history = (await client.readContactHistory("session", ["123"])).get("123");
  assert.equal(history, "1970-01-01T00:00:01.000Z · Собеседник: Вопрос\n1970-01-01T00:00:04.000Z · Вы: Ответ");
});

test("the Telegram password reaches MTProto unchanged through the controller and challenge service", async t => {
  const password = "  valid password   ";
  let submitted = "";
  const serialized = "1"+Buffer.from([1,0,1,65,1,187,...Buffer.alloc(256,23)]).toString("base64");
  const session = {
    claimChallenge: async () => ({passwordRequired:true,session:serialized,claim:{id:"fixture",token:"fixture"}}),
    releaseChallenge: async () => {},create: async () => ({ sessionId: randomUUID(), token: "fixture" }),
  } as unknown as TelegramSessionStore;
  const telegram = new TelegramClientService(session);
  Object.assign(telegram, { assertConfigured: () => {}, apiId:123, apiHash:"fixture" });
  t.mock.method(TelegramClient.prototype,"connect",async () => true);
  t.mock.method(TelegramClient.prototype,"destroy",async () => {});
  t.mock.method(TelegramClient.prototype,"getMe",async () => new Api.User({id:bigInt(1)}));
  t.mock.method(TelegramClient.prototype,"checkAuthorization",async () => false);
  t.mock.method(TelegramClient.prototype,"signInWithPassword",async (_options: object, callbacks: {password():Promise<string>}) => {
    submitted = await callbacks.password();
  });
  const controller = new TelegramController(telegram, session, new RateLimitService());
  assert.equal((await controller.verifyCode({ challenge_id: "challenge", code: "12345", password })).status, "authorized");
  assert.equal(submitted, password);
});

test("account, meeting, chat grants and linked participants scope idempotent history imports and briefing cleanup", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const owner = randomUUID(), stranger = randomUUID(), session = randomUUID(), subject = String(Date.now());
  const alice = randomUUID(), bob = randomUUID(), outsider = randomUUID(), meetingId = randomUUID();
  let value = "История Алисы", calls = 0;
  let afterDownload: (() => Promise<void>) | undefined;
  const telegram = {
    accountContacts: async () => ({contacts: await telegram.listPersonalContacts(session)}),
    listPersonalContacts: async () => [{ id: "11", name: "Алиса" }, { id: "12", name: "Борис" }, { id: "13", name: "Кира" }],
    readContactHistory: async (_session: string, ids: string[]) => {
      calls++;
      assert.deepEqual(ids, ["11"]);
      await afterDownload?.();
      return new Map([["11", value]]);
    },
  } as unknown as TelegramClientService;
  const service = new TelegramMeetingService(db, telegram, new AppConfigService());
  const importAlice = () => service.importHistory(owner, session, meetingId, [alice]);
  const prepareAlice = () => service.importSuggestionHistory(owner, session, meetingId, alice, "11");
  const selectChat = () => db.telegramSelectedChat.create({ data: { chatId: "11", sessionId: session } });
  const briefing = () => db.meetingBriefing.create({ data: { id: randomUUID(), meetingId, status: "ready", payload: { old: true } } });
  try {
    await db.appUser.createMany({ data: [owner, stranger].map(id => ({ id, name: "fixture" })) });
    await db.authIdentity.create({ data: { userId: owner, name: "fixture", provider: "telegram", subject } });
    await db.telegramSession.create({ data: {
      id: session, tokenHash: randomBytes(32), sessionCiphertext: Buffer.alloc(1),
      sessionIv: Buffer.alloc(12), sessionAuthTag: Buffer.alloc(16), telegramUser: { id: subject },
    } });
    await db.person.createMany({ data: [alice, bob, outsider].map(id => ({ id, userId: owner, name: id })) });
    await db.meeting.create({ data: { id: meetingId, userId: owner, title: "Встреча", type: "negotiation", goals: [{ id: randomUUID(), text: "Договориться", status: "pending" }], personId: bob,
      additionalParticipants: { create: [{ personId: alice, position: 0 }] } } });
    await db.meetingMaterial.create({ data: { id: randomUUID(), meetingId, type: "note", status: "ready", title: "Ручная", content: "сохранить" } });
    await assert.rejects(service.setContact(stranger, alice, "11", session), ForbiddenException);
    await assert.rejects(service.setContact(stranger, alice, null), NotFoundException);
    await assert.rejects(service.setContact(owner, alice, "99", session), ForbiddenException);
    await service.setContact(owner, alice, "11", session);
    await service.setContact(owner, bob, "12", session);
    await assert.rejects(service.setContact(owner, bob, "11", session), ConflictException);
    assert.deepEqual((await service.contacts(owner, session)).contacts, [
      { id: "11", name: "Алиса", person_id: alice }, { id: "12", name: "Борис", person_id: bob }, { id: "13", name: "Кира" },
    ]);
    await assert.rejects(importAlice(), ForbiddenException);
    await selectChat();
    await assert.rejects(service.importHistory(owner, session, meetingId, [alice, outsider]), ForbiddenException);
    await assert.rejects(service.importHistory(stranger, session, meetingId, [alice]), ForbiddenException);
    assert.equal(calls, 0);
    afterDownload = async () => { await db.telegramSelectedChat.deleteMany({ where: { sessionId: session } }); };
    await assert.rejects(importAlice(), ForbiddenException);
    await selectChat();
    assert.equal(await prepareAlice(), "not_selected");
    await selectChat();
    afterDownload = async () => { await db.telegramSession.update({ where: { id: session }, data: { revokedAt: new Date() } }); };
    assert.equal(await prepareAlice(), "unavailable");
    assert.equal(await db.meetingMaterial.count({ where: { meetingId, originKey: { not: null } } }), 0);
    await assert.rejects(importAlice(), ForbiddenException);
    await db.telegramSession.update({ where: { id: session }, data: { revokedAt: null } });
    afterDownload = undefined;
    await briefing();
    assert.deepEqual(await importAlice(), { imported: 1 });
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 0);
    const note = await db.meetingMaterial.findFirstOrThrow({ where: { meetingId, originKey: { not: null } } });
    assert.equal(note.content, value);
    assert.equal(note.indexStatus, "pending");
    await briefing();
    assert.deepEqual(await importAlice(), { imported: 0 });
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 1);
    value = "Новая история";
    await db.meetingMaterial.update({ where: { id: note.id }, data: { indexStatus: "ready" } });
    assert.deepEqual(await importAlice(), { imported: 1 });
    assert.equal((await db.meetingMaterial.findUniqueOrThrow({ where: { id: note.id } })).indexStatus, "pending");
    await briefing();
    await service.setContact(owner, alice, "13", session);
    assert.equal(await db.meetingMaterial.count({ where: { meetingId } }), 1);
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 0);
    await service.setContact(owner, alice, "11", session);
    assert.deepEqual(await importAlice(), { imported: 1 });
    await briefing();
    await db.$transaction(async tx => {
      await tx.meetingParticipant.deleteMany({ where: { meetingId, personId: alice } });
      await pruneTelegramHistory(tx, owner, meetingId);
    });
    assert.equal(await db.meetingMaterial.count({ where: { meetingId } }), 1);
    assert.equal(await db.meetingBriefing.count({ where: { meetingId } }), 0);
    assert.deepEqual(await service.setContact(owner, alice, null), { contact_id: null });
  } finally {
    await db.telegramSession.deleteMany({ where: { id: session } });
    await db.appUser.deleteMany({ where: { id: { in: [owner, stranger] } } });
    await db.$disconnect();
  }
});

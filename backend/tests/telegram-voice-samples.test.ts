import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { randomUUID } from "node:crypto";
import bigInt from "big-integer";
import { Api, utils } from "teleproto";
import { HttpException } from "@nestjs/common";
import type { PrincipalRequest } from "../src/auth/auth.types";
import { RateLimitService } from "../src/common/rate-limit.service";
import type { DatabaseService } from "../src/database/database.service";
import { MAX_PROFILE_AUDIO_BYTES, type SpeakerProfileService } from "../src/people/speaker-profile.service";
import { TelegramClientService } from "../src/telegram/telegram-client.service";
import { TelegramSessionStore, type StoredDialog } from "../src/telegram/telegram-session.store";
import { TelegramVoiceController } from "../src/telegram/telegram-voice.controller";

function status(code: number) {
  return (e: unknown) => e instanceof HttpException && e.getStatus() === code;
}

function message(id: number, chatId: string, voice: boolean, size: number, duration = 4) {
  const document = new Api.Document({
    id: bigInt(1000 + id), accessHash: bigInt(0), dcId: 2, fileReference: Buffer.alloc(0), date: 123,
    mimeType: "audio/ogg", size: bigInt(size), attributes: [new Api.DocumentAttributeAudio({ voice, duration })],
  });
  return new Api.Message({ id, message: "", peerId: utils.getPeer(bigInt(chatId)), date: 123,
    fwdFrom: id === 1 ? new Api.MessageFwdHeader({ date: 122 }) : undefined,
    media: new Api.MessageMediaDocument({ document }) });
}

function dialogStore() {
  const rows = new Map<string,StoredDialog>();
  return {
    rememberDialogs:async (_sid:string, page:StoredDialog[]) => { for (const row of page) rows.set(row.id,row); },
    recalledDialogs:async (_sid:string, ids:string[]) => ids.flatMap(id => rows.has(id) ? [rows.get(id)!] : []),
  };
}

function fixture() {
  const owner = randomUUID();
  const person = randomUUID();
  const request = { auth: { userId: owner } } as PrincipalRequest;
  const selectedId = "-100456";
  const token = "t".repeat(43);
  const stored = { user: { id: "123" }, sessionId: randomUUID(), telegramSession: "fixture" };
  const database = { authIdentity: { findUnique: async (args: { where: { userId_provider: { userId: string; provider: string } } }) => {
    const { userId, provider } = args.where.userId_provider;
    if (provider === "telegram") return { subject: userId === owner ? "123" : "456" };
    return null;
  } } };
  const sessions = new TelegramSessionStore(database as unknown as DatabaseService);
  Object.assign(sessions,dialogStore());
  sessions.accountState = async () => ({ enabled: null, generation: 0, name: null });
  sessions.resolve = async (credential) => credential === token ? stored : undefined;
  sessions.getSelectedChatIds = async (id) => {
    assert.equal(id, stored.sessionId);
    return [selectedId];
  };
  const calls = { dialogs: 0, messages: 0, downloads: 0, saved: [] as { userId: string; target: string | null; bytes: Buffer }[] };
  const messages = [
    message(1, selectedId, true, 3),
    message(2, selectedId, false, 3),
    message(3, "-100789", true, 3),
    message(4, selectedId, true, MAX_PROFILE_AUDIO_BYTES + 1),
    message(5, selectedId, true, 1),
    message(6, selectedId, true, 3, 45),
    message(7, selectedId, true, 3, 0),
  ];
  const transport = {
    async getDialogs() {
      calls.dialogs++;
      return [{ id: bigInt(123), title: "Private", inputEntity: new Api.InputPeerUser({userId:bigInt(123),accessHash:bigInt(1)}), dialog: { topMessage: 30 } },
        { id: bigInt(selectedId), title: "Selected", inputEntity: new Api.InputPeerChannel({channelId:bigInt(456),accessHash:bigInt(4)}), dialog: { topMessage: 20 } }];
    },
    async getMessages(peer: Api.InputPeerChannel, options: { ids?: number[]; filter?: unknown }) {
      calls.messages++;
      assert.equal(peer.channelId.toString(),"456");
      if (options.ids) return messages.filter((message) => options.ids!.includes(message.id));
      assert.ok(options.filter instanceof Api.InputMessagesFilterVoice);
      return messages;
    },
    async *iterDownload(media: Api.Message) {
      const { location, size } = utils.getFileInfo(media);
      assert.ok(location instanceof Api.InputDocumentFileLocation);
      assert.ok(size);
      calls.downloads++;
      yield Buffer.from("abc");
    },
  };
  const telegram = new TelegramClientService(sessions);
  Object.assign(telegram, { authorizedSession: async () => ({ client: transport }) });
  const profiles = { status: async () => ({ has_profile: false }), saveAudio: async (userId: string, target: string | null, bytes: Buffer) => {
    calls.saved.push({ userId, target, bytes });
    return { has_profile: true };
  } };
  const controller = new TelegramVoiceController(sessions, telegram, profiles as SpeakerProfileService, new RateLimitService());
  return { controller, request, selectedId, token, person, owner, calls, sessions };
}

test("voice sample access requires a live MTProto token linked to this app user and selected chat", async () => {
  const { controller, request, selectedId, token, calls } = fixture();
  const otherUser = { auth: { userId: randomUUID() } } as PrincipalRequest;
  await assert.rejects(controller.list(request, "expired"), status(401));
  await assert.rejects(controller.list(otherUser, token), status(403));
  await assert.rejects(controller.importSample(otherUser, token, { chat_id: selectedId, message_id: 1 }), status(403));
  await assert.rejects(controller.list(request, token, "123"), status(403));
  await assert.rejects(controller.importSample(request, token, { chat_id: "123", message_id: 1 }), status(403));
  assert.equal(calls.dialogs, 0);
  assert.equal(calls.messages, 0);
  assert.equal(calls.downloads, 0);
});

test("selected Telegram voice notes import into the chosen person or the owner's profile", async () => {
  const { controller, request, selectedId, token, person, owner, calls } = fixture();
  assert.deepEqual(await controller.list(request, token), { chats: [{ id: selectedId, title: "Selected" }] });
  const list = await controller.list(request, token, selectedId);
  assert.deepEqual(list.samples?.map(({ id }) => id), [1, 5]);
  assert.deepEqual(list.samples?.[0], { id: 1, date: new Date(123000).toISOString(), duration: 4, forwarded: true });
  for (const target of [person, null]) {
    const data = { chat_id: selectedId, message_id: 1, ...(target && { person_id: target }) };
    assert.deepEqual(await controller.importSample(request, token, data), { has_profile: true });
  }
  assert.deepEqual(calls.saved, [person, null].map((target) => ({ userId: owner, target, bytes: Buffer.from("abc") })));
});

test("import rechecks Telegram message peer, voice attribute and byte limits before saving", async () => {
  const { controller, request, selectedId, token, calls } = fixture();
  for (const [id, expected] of [[2, 404], [3, 404], [4, 413], [90, 404]]) {
    await assert.rejects(controller.importSample(request, token, { chat_id: selectedId, message_id: id }), status(expected));
  }
  assert.equal(calls.downloads, 0);
  await assert.rejects(controller.importSample(request, token, { chat_id: selectedId, message_id: 5 }), status(502));
  assert.equal(calls.downloads, 1);
  assert.equal(calls.saved.length, 0);
});


test("dialog and voice pagination preserve older selections and bound each request to one page", async () => {
  const sid = randomUUID();
  let selected = ["155"];
  const store = {
    ...dialogStore(),
    getSelectedChatIds: async () => selected,
    setSelectedChatIds: async (_session: string, ids: string[]) => { selected = [...ids]; },
  };
  const telegram = new TelegramClientService(store as unknown as TelegramSessionStore);
  const dialogs = Array.from({ length: 120 }, (_, index) => ({
    id: bigInt(101 + index), title: "Chat " + index, isUser: true, date: index === 49 ? undefined : 1000 + index,
    inputEntity:new Api.InputPeerUser({userId:bigInt(101+index),accessHash:bigInt(9)}), dialog: { topMessage: 1000 + index },
  }));
  let reads = 0;
  const transport = {
    async getDialogs(opts: { limit: number; offsetId?: number; offsetPeer?: Api.InputPeerUser; offsetDate?: number; ignorePinned?: boolean }) {
      reads++;
      assert.ok(opts.limit <= 51);
      const start = opts.offsetId ? opts.offsetId - 999 : 0;
      if (start) { assert.equal(opts.offsetPeer?.userId.toString(), String(100+start)); assert.equal(opts.ignorePinned, true); }
      if (start === 50) assert.equal(opts.offsetDate, undefined, "undated dialog cursors must not filter out dated dialogs");
      return dialogs.slice(start, start + opts.limit);
    },
    async getMessages(peer: Api.InputPeerUser, opts: { limit: number; offsetId?: number }) {
      assert.equal(peer.userId.toString(), "155");
      const offset = opts.offsetId ?? 85;
      return Array.from({ length: Math.min(opts.limit, offset - 1) }, (_, index) => message(offset - index - 1, "155", true, 10));
    },
  };
  Object.assign(telegram, { authorizedSession: async () => ({ client: transport }) });
  assert.deepEqual(await telegram.listVoiceSamples(sid), { chats: [{ id: "155", title: "155" }] });
  assert.equal(reads, 1);
  const unresolved = await telegram.listVoiceSamples(sid, "155", undefined, true);
  assert.ok(unresolved.lookup_cursor);
  assert.equal(reads, 2);
  const first = await telegram.listVoiceSamples(sid, "155", undefined, true, unresolved.lookup_cursor);
  assert.equal(first.samples?.length, 50);
  assert.equal(first.next_before, 35);
  assert.equal(reads, 3);
  const next = await telegram.listVoiceSamples(sid, "155", first.next_before ?? undefined, true);
  assert.equal(next.samples?.[0].id, 34);
  assert.equal(next.next_before, null);
  assert.equal(reads, 3);

  const page = await telegram.listDialogsPage(sid, "start");
  const older = await telegram.listDialogsPage(sid, page.next_cursor!);
  assert.equal(older.dialogs[0].id, "151");
  await telegram.updateSelectedDialogs(sid, ["155", page.dialogs[0].id, older.dialogs[0].id]);
  assert.deepEqual(selected, ["155", "101", "151"]);
  await telegram.updateSelectedDialogs(sid, ["155", "151"]);
  assert.deepEqual(selected, ["155", "151"]);
  await assert.rejects(telegram.listDialogsPage(sid, "invalid"), status(400));
});


test("voice import rejects unsupported durations and honors chat removal while downloading", async () => {
  const { controller, request, selectedId, token, calls, sessions } = fixture();
  for (const id of [6, 7]) {
    await assert.rejects(controller.importSample(request, token, { chat_id: selectedId, message_id: id }), status(404));
  }
  assert.equal(calls.downloads, 0);
  sessions.getSelectedChatIds = async () => calls.downloads ? [] : [selectedId];
  await assert.rejects(controller.importSample(request, token, { chat_id: selectedId, message_id: 1 }), status(403));
  assert.equal(calls.downloads, 1);
  assert.equal(calls.saved.length, 0);
});

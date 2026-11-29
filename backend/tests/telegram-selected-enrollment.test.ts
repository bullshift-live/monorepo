import "reflect-metadata";
import { isolateTelegramWorkerDatabase } from "./telegram-worker-database";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { BadRequestException } from "@nestjs/common";
import { AppConfigService } from "../src/config/app-config.service";
import { DatabaseService } from "../src/database/database.service";
import { SpeakerProfileService } from "../src/people/speaker-profile.service";
import { SelectedEnrollmentWorker } from "../src/telegram/selected-enrollment.worker";
import type { TelegramClientService } from "../src/telegram/telegram-client.service";

const databaseUrl = isolateTelegramWorkerDatabase();
const modelId = "enrollment-test-model";

async function account(db: DatabaseService) {
  const userId = randomUUID();
  const sessionId = randomUUID();
  const subject = String(randomBytes(6).readUIntBE(0, 6));
  await db.appUser.create({ data: { id: userId, name: "Owner", personalTelegramEnabled: true } });
  await db.telegramSession.create({ data: {
    id: sessionId, ownerId: userId, telegramUser: { id: subject },
    tokenHash: randomBytes(32), sessionCiphertext: randomBytes(1),
    sessionIv: randomBytes(12), sessionAuthTag: randomBytes(16),
  } });
  await db.authIdentity.create({ data: { userId, provider: "telegram", subject, name: "Owner" } });
  return { userId, sessionId };
}

function service(db: DatabaseService) {
  const profiles = new SpeakerProfileService(db, {} as never, { modelId } as never, {} as never);
  profiles.buildAudioProfile = async () => ({ model: modelId, embedding: [1] });
  return profiles;
}

test("existing selected private chats acquire a reusable person and profile scoped to their owner", { skip: !databaseUrl }, async () => {
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const first = await account(db);
  const other = await account(db);
  const chatId = "7148731";
  try {
    // Two accounts can independently select the same Telegram contact; the second already linked it manually.
    const manualProfile = { [modelId]: { model: modelId, embedding: [42] } };
    const manual = await db.person.create({ data: { id: randomUUID(), userId: other.userId, name: "My contact", speakerProfiles: manualProfile } });
    await db.personIdentity.create({ data: { userId: other.userId, provider: "telegram", externalId: chatId, personId: manual.id } });
    await db.telegramSelectedChat.createMany({ data: [first, other].map(owner => ({ sessionId: owner.sessionId, chatId })) });
    const audioReads: boolean[] = [];
    const telegram = { async readEnrollmentPage(sessionId: string, selectedId: string, _before: number | null, active: () => Promise<boolean>, _dialog: unknown, fetchAudio: boolean) {
      assert.equal(selectedId, chatId);
      assert.ok(await active());
      assert.equal(sessionId, first.sessionId);
      audioReads.push(fetchAudio);
      if (fetchAudio) {
        assert.ok(await db.personIdentity.findFirst({ where: { userId: first.userId, externalId: chatId } }));
      }
      const id = (_before ?? 7) - 1;
      const available = fetchAudio && id > 0;
      // Two messages containing identical audio contribute only one vote.
      return { name: "Telegram contact", audio: available ? Buffer.from([Math.max(2,id)]) : undefined,
        before: available ? id : null };
    } } as unknown as TelegramClientService;
    const worker = new SelectedEnrollmentWorker(db, telegram, service(db), new AppConfigService());
    for (let i = 0; i < 11; i++) await worker.runOnce();
    const links = await db.personIdentity.findMany({ where: { userId: { in: [first.userId, other.userId] }, provider: "telegram", externalId: chatId }, include: { person: true } });
    assert.equal(links.length, 2);
    const discovered = links.find(link => link.userId === first.userId)?.person;
    assert.equal(discovered?.name, "Telegram contact");
    assert.deepEqual(discovered?.speakerProfiles, { [modelId]: { model: modelId, embedding: [1] } });
    const preserved = links.find(link => link.userId === other.userId)?.person;
    assert.equal(preserved?.id, manual.id);
    assert.equal(preserved?.name, manual.name);
    assert.deepEqual(preserved?.speakerProfiles, manualProfile);
    assert.equal(await db.person.count({ where: { userId: { in: [first.userId, other.userId] } } }), 2);
    assert.deepEqual(audioReads, [false, ...Array(7).fill(true)]);
  } finally {
    await db.appUser.deleteMany({ where: { id: { in: [first.userId, other.userId] } } });
    await db.$disconnect();
  }
});

test("deselecting and reselecting during a Telegram read fences the old result", { skip: !databaseUrl }, async () => {
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const { userId, sessionId } = await account(db);
  const chatId = "7148732";
  try {
    await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
    let authorizedAfterReplacement: boolean | undefined;
    const telegram = { async readEnrollmentPage(_session: string, _chat: string, _before: number | null, active: () => Promise<boolean>) {
      await db.telegramSelectedChat.delete({ where: { sessionId_chatId: { sessionId, chatId } } });
      await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
      authorizedAfterReplacement = await active();
      return { name: "Withdrawn", audio: Buffer.from([17]), before: null };
    } } as unknown as TelegramClientService;
    const worker = new SelectedEnrollmentWorker(db, telegram, service(db), new AppConfigService());
    await worker.runOnce();
    assert.equal(authorizedAfterReplacement, false);
    assert.equal(await db.person.count({ where: { userId } }), 0);
    assert.equal(await db.personIdentity.count({ where: { userId, provider: "telegram" } }), 0);
  } finally {
    await db.appUser.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  }
});

test("a selected contact without voice becomes a person, and a single later voice leaves the profile pending", { skip: !databaseUrl }, async () => {
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const { userId, sessionId } = await account(db);
  const chatId = "7148733";
  try {
    await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
    let audio: Buffer | undefined;
    const telegram = { async readEnrollmentPage() {
      return { name: "Contact without voice", audio, before: audio ? 123 : null };
    } } as unknown as TelegramClientService;
    const worker = new SelectedEnrollmentWorker(db, telegram, service(db), new AppConfigService());
    await worker.runOnce(); // Discover and link the person.
    await worker.runOnce(); // No suitable voice exists yet.
    const before = await db.personIdentity.findFirstOrThrow({ where: { userId, externalId: chatId }, include: { person: true } });
    assert.deepEqual(before.person.speakerProfiles, {});
    audio = Buffer.from([9]);
    // Bring the scheduled rescan forward without making a new chat selection.
    const advanced = await db.$executeRaw`UPDATE telegram_selected_enrollments SET next_at=now()
      WHERE session_id=${sessionId}::uuid AND chat_id=${chatId} AND next_at IS NOT NULL`;
    assert.equal(advanced, 1);
    await worker.runOnce();
    const people = await db.person.findMany({ where: { userId } });
    assert.equal(people.length, 1);
    assert.equal(people[0].id, before.personId);
    assert.deepEqual(people[0].speakerProfiles, {});
  } finally {
    await db.appUser.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  }
});

test("unusable audio advances to an older Telegram voice after a worker restart", { skip: !databaseUrl }, async () => {
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const { userId, sessionId } = await account(db);
  const chatId = "7148734";
  try {
    await db.telegramSelectedChat.create({ data: { sessionId, chatId } });
    const offsets: (number | null)[] = [];
    const telegram = { async readEnrollmentPage(_session: string, _chat: string, before: number | null,
      _active: () => Promise<boolean>, _dialog: unknown, fetchAudio: boolean) {
      if (!fetchAudio) return { name: "Contact", before: null };
      offsets.push(before);
      return { name: "Contact", before: before === null ? 191 : before > 186 ? before - 1 : null, audio: before === 186 ? undefined : Buffer.from([before ?? 0]) };
    } } as unknown as TelegramClientService;
    const profiles = service(db);
    profiles.buildAudioProfile = async audio => {
      if (audio[0] === 0) throw new BadRequestException("Unusable sample");
      return { model: modelId, embedding: [1] };
    };
    const next = async () => new SelectedEnrollmentWorker(db, telegram, profiles, new AppConfigService()).runOnce();
    await next();
    await next();
    await next();
    for (let i = 0; i < 5; i++) await next();
    assert.deepEqual(offsets, [null, 191, 190, 189, 188, 187, 186]);
    const person = await db.person.findFirstOrThrow({ where: { userId } });
    assert.deepEqual(person.speakerProfiles, { [modelId]: { model: modelId, embedding: [1] } });
  } finally {
    await db.appUser.deleteMany({ where: { id: userId } });
    await db.$disconnect();
  }
});

test("Telegram FloodWait postpones other enrollment reads on the same session", { skip: !databaseUrl }, async () => {
  const db = new DatabaseService({ datasourceUrl: databaseUrl });
  const { userId, sessionId } = await account(db);
  try {
    await db.telegramSelectedChat.createMany({ data: ["715001","715002"].map(chatId => ({sessionId,chatId})) });
    let calls = 0;
    const telegram = { async readEnrollmentPage() {
      calls++;
      throw Object.assign(new Error("FLOOD_WAIT_120"), {seconds:120});
    } } as unknown as TelegramClientService;
    const worker = new SelectedEnrollmentWorker(db,telegram,service(db),new AppConfigService());
    assert.equal(await worker.runOnce(),true);
    assert.equal(await worker.runOnce(),false);
    assert.equal(calls,1);
  } finally {
    await db.appUser.deleteMany({where:{id:userId}});
    await db.$disconnect();
  }
});

test("group voice enrollment keeps senders separate and ignores repeated audio", {skip:!databaseUrl},async()=>{
  const db=new DatabaseService({datasourceUrl:databaseUrl});
  const {userId,sessionId}=await account(db);
  const group="-555", grant=randomUUID(), sender="12345", second="23456";
  try {
    await db.telegramSelectedChat.create({data:{sessionId,chatId:group}});
    await db.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,grant_id,peer,title,high_id)
      VALUES(${sessionId}::uuid,${group},${grant}::uuid,'{"kind":"chat","id":"555"}','Group',0)`;
    const people=[];
    for(const id of [sender,second]){
      const person=await db.person.create({data:{id:randomUUID(),userId,name:id}});
      await db.personIdentity.create({data:{userId,personId:person.id,provider:"telegram",externalId:id}});
      people.push(person.id);
    }
    for(let i=1;i<=8;i++){
      await db.$executeRaw`INSERT INTO telegram_group_notification_messages(session_id,chat_id,grant_id,message_id,sender_id,outgoing,body,voice_document_id,sent_at)
        VALUES(${sessionId}::uuid,${group},${grant}::uuid,${i},${i===3?second:sender},false,'test',${String(i)},now())`;
    }
    const telegram={readInvitationVoice:async(_scope:unknown,turn:{id:number})=>Buffer.from([Math.max(2,turn.id)])} as unknown as TelegramClientService;
    const worker=new SelectedEnrollmentWorker(db,telegram,service(db),new AppConfigService());
    for(let i=0;i<6;i++) assert.equal(await worker.runOnce(),true);
    assert.deepEqual((await db.person.findUniqueOrThrow({where:{id:people[0]}})).speakerProfiles,{});
    await worker.runOnce();
    assert.ok(modelId in ((await db.person.findUniqueOrThrow({where:{id:people[0]}})).speakerProfiles as object));
    assert.deepEqual((await db.person.findUniqueOrThrow({where:{id:people[1]}})).speakerProfiles,{});
  } finally {await db.appUser.delete({where:{id:userId}});await db.$disconnect();}
});

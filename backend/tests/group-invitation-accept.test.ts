import "reflect-metadata";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { DatabaseService } from "../src/database/database.service";
import { MeetingSuggestionsService } from "../src/meetings/meeting-suggestions.service";
import { TelegramMeetingService } from "../src/telegram/telegram-meeting.service";

test("accepting a selected group invitation preserves an explicit participant without creating a Telegram contact", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const telegram = new TelegramMeetingService(db,{} as never,{} as never);
  const user = randomUUID(), other = randomUUID(), person = randomUUID(), foreign = randomUUID();
  const subject = randomUUID(), session = randomUUID(), grant = randomUUID(), chat = "-100123", connection = "personal:"+grant;
  const service = new MeetingSuggestionsService(db,{} as never,{
    async prepareAcceptedSuggestion(userId:string, suggestionId:string, meetingId:string, sessionId:string|null) {
      assert.equal(sessionId,session);
      return db.$transaction(tx => telegram.acceptedSuggestionTargets(tx,userId,suggestionId,meetingId,sessionId));
    },
  } as never, {} as never);
  try {
    await db.appUser.createMany({data:[{id:user,name:"Owner",personalTelegramEnabled:true},{id:other,name:"Other"}]});
    await db.authIdentity.create({data:{userId:user,provider:"telegram",subject,name:"Owner"}});
    await db.person.createMany({data:[{id:person,userId:user,name:"Участник"},{id:foreign,userId:other,name:"Другой"}]});
    await db.telegramSession.create({data:{id:session,ownerId:user,tokenHash:randomBytes(32),sessionCiphertext:Buffer.alloc(1),
      sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16),telegramUser:{id:subject}}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:chat}});
    await db.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,grant_id,peer,title,high_id)
      VALUES (${session}::uuid,${chat},${grant}::uuid,'{}'::jsonb,'Team',100)`;
    await db.telegramBusinessConnection.create({data:{id:connection,telegramSubject:subject,enabled:true,revision:1}});
    for (const [index, participant] of [undefined,person].entries()) {
      const suggestion = randomUUID();
      await db.meetingSuggestion.create({data:{id:suggestion,userId:user,connectionId:connection,chatId:chat,messageId:index+1,
        messageDate:123,revision:1,title:"Общий созвон",contactName:"Команда"}});
      await assert.rejects(service.accept(user,suggestion,foreign),/not found/i);
      const accepted = await service.accept(user,suggestion,participant);
      const id = accepted.meeting_id;
      assert.deepEqual(await service.accept(user,suggestion,participant),accepted);
      assert.equal((await db.meeting.findUniqueOrThrow({where:{id}})).personId,participant ?? null);
      assert.equal(await db.meetingParticipant.count({where:{meetingId:id}}),0);
      assert.equal(await db.person.count({where:{userId:user}}),1);
      assert.equal(await db.personIdentity.count({where:{userId:user,provider:"telegram",externalId:chat}}),0);
      const targets = () => db.$transaction(tx => telegram.acceptedSuggestionTargets(tx,user,suggestion,id,session));
      assert.deepEqual(await targets(),{people:participant ? [participant] : [],targets:[],sessionActive:true});
      assert.deepEqual(await service.prepare(user,suggestion,participant,undefined),await targets());
      if (participant) {
        await db.meeting.update({where:{id},data:{personId:null}});
        assert.deepEqual((await targets()).people,[]);
      }
    }
  } finally {
    await db.telegramBusinessConnection.deleteMany({where:{id:connection}});
    await db.appUser.deleteMany({where:{id:{in:[user,other]}}});
    await db.$disconnect();
  }
});

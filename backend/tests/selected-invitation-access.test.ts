import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { createImportedMeeting } from "../src/meetings/create-imported-meeting";
import { suggestionAccess } from "../src/telegram/suggestion-access";

test("reselecting a Telegram peer cannot restore suggestions or private notes from its previous grant", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const userId = randomUUID(), subject = randomUUID(), sessionId = randomUUID(), chat = "191";
  const personId = randomUUID();
  try {
    await db.appUser.create({data:{id:userId,name:"Fixture",personalTelegramEnabled:true}});
    await db.authIdentity.create({data:{userId,provider:"telegram",subject,name:"Fixture"}});
    await db.telegramSession.create({data:{id:sessionId,ownerId:userId,telegramUser:{id:subject},tokenHash:randomBytes(32),
      sessionCiphertext:randomBytes(1),sessionIv:randomBytes(12),sessionAuthTag:randomBytes(16)}});
    const select = async () => {
      await db.telegramSelectedChat.create({data:{sessionId,chatId:chat}});
      return db.telegramPersonalInvitationCursor.create({data:{sessionId,chatId:chat,peer:{},title:"Fixture",highId:0}});
    };
    const original = await select(), source = "personal:" + original.grantId;
    await db.telegramBusinessConnection.create({data:{id:source,telegramSubject:subject,enabled:true,revision:0}});
    await db.person.create({data:{id:personId,userId,name:"Fixture"}});
    const meetingId = await db.$transaction(tx => createImportedMeeting(tx,userId,randomUUID(),"Fixture",[personId],null));
    await db.meetingSuggestion.createMany({data:["accepted","pending"].map((status,index) => ({
      id:randomUUID(),userId,connectionId:source,chatId:chat,messageId:index+1,messageDate:1,revision:1,contactName:"Fixture",
      title:"Fixture",status,...(status==="accepted" && {acceptedPersonId:personId,meetingId}),
    }))});
    await db.meetingMaterial.create({data:{id:randomUUID(),meetingId,type:"note",title:"Fixture",content:"Private fixture",status:"ready",
      originKey:"telegram:"+personId+":"+chat}});
    const visible = () => db.$queryRaw<{id:string}[]>`SELECT s.id FROM meeting_suggestions s
      WHERE s.user_id=${userId}::uuid AND ${suggestionAccess()}`;
    assert.equal((await visible()).length,2);
    await db.telegramSelectedChat.deleteMany({where:{sessionId,chatId:chat}});
    await select();
    assert.equal((await visible()).length,0);
    assert.equal(await db.meetingSuggestion.count({where:{userId}}),0);
    assert.equal(await db.meetingMaterial.count({where:{meetingId}}),0);
    assert.equal(await db.meeting.count({where:{id:meetingId}}),1);
  } finally {
    await db.appUser.deleteMany({where:{id:userId}});
    await db.$disconnect();
  }
});

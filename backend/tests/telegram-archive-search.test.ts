import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import type { MaterialEmbeddingsService } from "../src/meetings/material-embeddings.service";
import { MaterialIndexService } from "../src/meetings/material-index.service";

test("meeting retrieval finds a fact outside its imported Telegram excerpt and enforces the original grant", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const user = randomUUID(), subject = randomUUID(), peer = "71529", session = randomUUID();
  const person = randomUUID(), meeting = randomUUID(), material = randomUUID(), origin = `telegram:${person}:${peer}`;
  const index = new MaterialIndexService(db, {model:"fixture",dimensions:3,isConfigured:() => false} as unknown as MaterialEmbeddingsService);
  const search = async (origins?: string[], as = user) => (await index.search(as,meeting,"Уточнить сертификацию",AbortSignal.timeout(5000),origins)).hits;
  const old = "При сертификации нужно проверить образец Z-821";
  try {
    await db.appUser.create({data:{id:user,name:"fixture"}});
    await db.person.create({data:{id:person,userId:user,name:"fixture"}});
    await db.authIdentity.create({data:{userId:user,provider:"telegram",subject,name:"fixture"}});
    await db.telegramSession.create({data:{id:session,telegramUser:{id:subject},tokenHash:randomBytes(32),
      sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
    await db.personIdentity.create({data:{userId:user,personId:person,provider:"telegram",externalId:peer}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:peer}});
    const {grantId} = await db.telegramContextCursor.findFirstOrThrow({where:{userId:user,chatId:peer}});
    await db.meeting.create({data:{id:meeting,userId:user,personId:person,title:"Контекст",type:"negotiation",
      goals:[{id:randomUUID(),text:"Согласовать",status:"pending"}]}});
    await db.meetingMaterial.create({data:{id:material,meetingId:meeting,title:"Telegram",type:"note",status:"ready",
      originKey:origin,content:"Свежая переписка о встрече"}});
    await db.$executeRaw`UPDATE meeting_materials SET telegram_grant_id=${grantId}::uuid WHERE id=${material}::uuid`;
    const populate = () => db.$executeRaw`INSERT INTO telegram_context_messages(user_id,session_id,chat_id,message_id,sent_at,outgoing,body)
      SELECT ${user}::uuid,${session}::uuid,${peer},n,now(),false,
        CASE WHEN n=1 THEN ${old} ELSE 'Свежая переписка о встрече' END FROM generate_series(1,180) n`;
    await populate();
    const hits = await search([origin]);
    const citation = hits.find(hit => hit.excerpt.includes("Z-821"));
    assert.ok(citation);
    assert.equal(citation.material_id,material);
    assert.equal(citation.telegram_message_id,1);
    assert.equal(old.slice(citation.start_offset,citation.end_offset),citation.excerpt);
    assert.equal((await search([])).length,0);
    assert.equal((await search(undefined,randomUUID())).length,0);
    await db.telegramSession.update({where:{id:session},data:{expiresAt:new Date(0)}});
    assert.ok(!(await search()).some(hit => hit.excerpt.includes("Z-821")));
    await db.telegramSession.update({where:{id:session},data:{expiresAt:new Date(Date.now()+60_000)}});
    await db.meeting.update({where:{id:meeting},data:{preparationScope:{people:[],telegram:[]}}});
    assert.ok(!(await search([origin])).some(hit => hit.excerpt.includes("Z-821")));
    await db.meeting.update({where:{id:meeting},data:{preparationScope:{people:[person],telegram:[origin]},personId:null}});
    assert.ok(!(await search([origin])).some(hit => hit.excerpt.includes("Z-821")));
    await db.meeting.update({where:{id:meeting},data:{personId:person}});
    await db.telegramSelectedChat.deleteMany({where:{sessionId:session,chatId:peer}});
    await db.telegramSelectedChat.create({data:{sessionId:session,chatId:peer}});
    await populate();
    assert.ok(!(await search([origin])).some(hit => hit.excerpt.includes("Z-821")));
  } finally {
    await db.telegramSession.deleteMany({where:{id:session}});
    await db.appUser.deleteMany({where:{id:user}});
    await db.$disconnect();
  }
});

import "reflect-metadata";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { MemoryLocalSources } from "../src/memory/memory-local-sources";
import type { MaterialEmbeddingsService } from "../src/meetings/material-embeddings.service";
import type { KnowledgeGbrainService } from "../src/knowledge/knowledge-gbrain.service";

test("account memory searches source records and rechecks the original grant, contact, transcript and revision", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const userId = randomUUID(), outsider = randomUUID(), personId = randomUUID(), other = randomUUID();
  const sessionId = randomUUID(), subject = randomUUID(), chatId = "70172";
  const embeddings = { isConfigured: () => true, model: "memory-test", dimensions: 3, embed: async () => [[1,0,0]] };
  const memory = new MemoryLocalSources(db,embeddings as unknown as MaterialEmbeddingsService,{} as KnowledgeGbrainService);
  const meetingId = randomUUID(), reportId = randomUUID();
  t.after(async () => {
    await db.telegramSession.deleteMany({where:{id:sessionId}});
    await db.appUser.deleteMany({where:{id:{in:[userId,outsider]}}});
    await db.$disconnect();
  });
  await db.appUser.createMany({data:[{id:userId,name:"Owner"},{id:outsider,name:"Other account"}]});
  await db.person.createMany({data:[
    {id:personId,userId,name:"Alex",notes:"SSO logging preferred."},
    {id:other,userId,name:"Alex",notes:"Different person: privatecode"},
    {id:randomUUID(),userId:outsider,name:"Alex",notes:"Another account: restrictedcode"},
  ]});
  await db.meeting.create({data:{id:meetingId,userId,personId,title:"SSO discussion",type:"negotiation",goals:[{text:"Decide scope"}],status:"ended"}});
  await db.meetingMaterial.create({data:{id:randomUUID(),meetingId,title:"Signed scope",content:"SSO for mobile.",status:"ready",type:"note"}});
  const session = await db.assistantSession.create({data:{id:randomUUID(),userId,meetingId}});
  const turn = await db.assistantEvent.create({data:{sessionId:session.id,payload:{type:"transcript.final",speaker:"user",transcript:"SSO on Monday"}}});
  await db.assistantEvent.create({data:{sessionId:session.id,payload:{type:"meeting.action_result",action:"mark_moment",target_event_id:Number(turn.id)}}});
  await db.meetingReport.create({data:{id:reportId,meetingId,status:"ready",confirmedAt:new Date(),payload:{
    summary:"SSO pending",important_moments:[{target_event_id:Number(turn.id),transcript:"Manually selected quotation"}],
  }}});
  await db.commitment.create({data:{reportId,personId,sourceKey:"sso",what:"Ship SSO",dueDate:new Date("2026-12-04"),eventIds:[]}});
  const doc = await db.knowledgeItem.create({data:{userId,kind:"document",originKey:"drive:fixture:sso",title:"Imported terms"}});
  await db.knowledgePassage.create({data:{itemId:doc.id,ordinal:0,text:"SSO for mobile and web.",location:"p. 2"}});
  await db.$executeRaw`UPDATE knowledge_passages SET embedding='[1,0,0]'::vector,embedding_model='memory-test',embedding_dimensions=3
    WHERE item_id=${doc.id}::uuid`;
  await db.meetingKnowledgeSource.create({data:{userId,meetingId,itemId:doc.id,position:0}});
  await db.authIdentity.create({data:{userId,provider:"telegram",subject,name:"Owner"}});
  await db.telegramSession.create({data:{id:sessionId,telegramUser:{id:subject},tokenHash:randomBytes(32),
    sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
  await db.personIdentity.create({data:{userId,personId,provider:"telegram",externalId:chatId}});
  await db.telegramSelectedChat.create({data:{sessionId,chatId}});
  await db.telegramContextCursor.updateMany({where:{userId,sessionId,chatId},data:{checked:true,freshUntil:new Date(Date.now()+600_000)}});
  const { grantId } = await db.telegramContextCursor.findFirstOrThrow({where:{userId,sessionId,chatId}});
  await db.meetingMaterial.create({data:{id:randomUUID(),meetingId,title:"Selected chat snapshot",content:"SSO snapshot",
    type:"note",status:"ready",originKey:`telegram:${personId}:${chatId}`,telegramGrantId:grantId}});
  await db.telegramContextMessage.create({data:{userId,sessionId,chatId,messageId:1,sentAt:new Date(),outgoing:false,body:"SSO explicitly approved"}});
  await db.knowledgeItem.create({data:{userId,personId,kind:"decision",title:"SSO approval",telegramGrantId:grantId,telegramMessageId:1}});

  const profile = await memory.contactOverview(userId,personId,"Alex");
  assert.equal(profile[0]?.kind,"contact_note");
  assert.equal(profile[0]?.quote,"SSO logging preferred.");
  assert.deepEqual(await memory.resolve(outsider,null,[profile[0]]),[]);
  assert.deepEqual(await memory.resolve(userId,other,[profile[0]]),[]);

  await db.person.update({where:{id:personId},data:{name:"Dima @work"}});
  const variants = ["Дима","Dima","Dmitry"];
  assert.equal((await memory.contactOverview(userId,null,"Дмитрий","behavior",variants))[0]?.href,"/people/"+personId);
  assert.deepEqual(await memory.contactOverview(outsider,null,"Дмитрий","behavior",variants),[]);
  assert.deepEqual(await memory.contactOverview(userId,null,"Дмитрий Иванов","behavior",variants),[]);
  await db.person.update({where:{id:other},data:{name:"Дмитрий"}});
  assert.equal((await memory.contactOverview(userId,null,"Дмитрий","behavior",variants)).length,2);
  await db.person.update({where:{id:personId},data:{name:"Андрей из команды"}});
  const question = "Андрея";
  assert.equal((await memory.contactOverview(userId,null,question))[0]?.href,"/people/"+personId);
  await db.person.update({where:{id:other},data:{name:"Андрей Коллега"}});
  const candidates = await memory.contactOverview(userId,null,question);
  assert.equal(candidates.length,2);
  assert.ok(candidates.every(source => source.kind==="contact"));
  assert.deepEqual(await memory.resolve(userId,null,candidates),candidates);
  assert.deepEqual(await memory.resolve(outsider,null,candidates),[]);
  assert.equal((await memory.contactOverview(userId,personId,question))[0]?.href,"/people/"+personId);

  const hits = await memory.search(userId,personId,"What was agreed on SSO?");
  assert.deepEqual(new Set(hits.map(hit => hit.kind)),new Set(["material","moment","meeting","report","commitment","contact_note","drive","telegram","decision"]));
  assert.match(hits.find(h => h.kind==="commitment")!.quote,/2026-12-04/);
  assert.deepEqual(await memory.resolve(userId,personId,hits),hits);
  assert.ok(hits.some(s=>s.quote==="SSO snapshot"));
  assert.ok(hits.some(s=>s.quote==="SSO explicitly approved" && s.kind==="telegram"));
  assert.deepEqual(await memory.resolve(outsider,null,hits),[]);
  assert.deepEqual(await memory.resolve(userId,other,hits),[]);
  assert.deepEqual(await memory.search(userId,other,"SSO"),[]);
  assert.deepEqual(await memory.search(outsider,null,"SSO"),[]);
  assert.equal((await memory.search(userId,personId,"identity federation")).find(h=>h.kind==="drive")?.href,"/knowledge?item="+doc.id);

  const secondMeeting = await db.meeting.create({data:{id:randomUUID(),userId,title:"Second meeting",type:"negotiation",goals:[{text:"Review"}]}});
  const attachment = {title:"Reserve",content:"Oriole buffer",type:"note",status:"ready"};
  await db.meetingMaterial.createMany({data:[
    {id:randomUUID(),meetingId,...attachment,originKey:"drive:subject:shared"},
    {id:randomUUID(),meetingId:secondMeeting.id,...attachment,originKey:"drive:subject:shared"},
    {id:randomUUID(),meetingId,...attachment,originKey:"drive:subject:separate"},
  ]});
  const sameText = (await memory.search(userId,null,"Oriole")).filter(source => source.quote==="Oriole buffer");
  assert.equal(sameText.length,2);
  await db.telegramSession.update({where:{id:sessionId},data:{expiresAt:new Date(0)}});
  assert.deepEqual(await memory.resolve(userId,personId,hits.filter(s=>["telegram","decision"].includes(s.kind))),[]);
  await db.telegramSession.update({where:{id:sessionId},data:{expiresAt:new Date(Date.now()+60_000)}});
  await db.telegramSelectedChat.deleteMany({where:{sessionId,chatId}});
  await db.meeting.update({where:{id:meetingId},data:{retainTranscript:false}});
  await db.knowledgePassage.updateMany({where:{itemId:doc.id},data:{text:"SSO removed from scope"}});
  await db.person.update({where:{id:personId},data:{notes:"New note."}});
  const saved = await memory.search(userId,personId,"selected quotation");
  assert.ok(saved.some(source => source.kind==="moment" && source.quote==="Manually selected quotation"));
  const remaining = await memory.resolve(userId,personId,hits);
  assert.deepEqual(new Set(remaining.map(h=>h.kind)),new Set(["material","meeting","report","commitment","moment"]));
  assert.ok(!remaining.some(h=>h.quote.includes("SSO on Monday")));
});

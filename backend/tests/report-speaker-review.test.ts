import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { AssistantService } from "../src/assistant/assistant.service";
import { AppConfigService } from "../src/config/app-config.service";
import type { WhisperService } from "../src/transcription/whisper.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";
import { expireAssistantSessions } from "../src/assistant/report-retention";
import { ReportHistoryService } from "../src/assistant/report-history.service";

test("reviews retained turns after expiry with session-scoped atomic corrections", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const service = new ReportHistoryService(db);
  const owner = randomUUID(), meetingId = randomUUID(), personId = randomUUID(), outsider = randomUUID();
  const session = randomUUID(), otherSession = randomUUID();
  try {
    await db.appUser.create({ data: { id: owner, name: "Reviewer" } });
    await db.person.create({ data: { id: personId, userId: owner, name: "Participant" } });
    await db.meeting.create({ data: { id: meetingId, userId: owner, personId, title: "Discussion", status: "ended", goals: [{ id: randomUUID(), text: "Review", status: "open" }], type: "negotiation" } });
    const report = await db.meetingReport.create({ data: { id: randomUUID(), meetingId, status: "ready" } });
    await db.assistantSession.createMany({ data: [session, otherSession].map(id => ({
      id, meetingId, userId: owner, status: "closed", expiresAt: new Date(0),
    })) });
    const segment = { speaker: "unknown", transcript: "Hello", guest_tag: 2 };
    const turns = [];
    for (const [i, sessionId] of [session, session, session, otherSession].entries()) {
      const ids = [];
      for (const type of ["transcript.final", "response"]) {
        const row = await db.assistantEvent.create({ data: { sessionId, payload: {
          type, request_id: i === 0 ? "hint_budget" : String(i), transcript: "Hello", segments: [{ ...segment, embedding: ["excluded"] }], private_debug: "excluded",
          text: "old hint", hint: {sources: [{excerpt: "old confidential source"}]},
        } } });
        ids.push(Number(row.id));
      }
      turns.push(ids);
    }
    // The caller may choose a hint_ prefix for genuine speech. A marker in a different session
    // must not change that turn's classification, even if its request ID is identical.
    await db.assistantEvent.createMany({ data: [
      {sessionId: otherSession, payload:{type:"meeting.action_result", action:"next_hint", request_id:"hint_budget"}},
      {sessionId: session, payload:{type:"meeting.action_result", action:"next_hint", request_id:"manual-request"}},
    ]});
    const hint = await db.assistantEvent.create({data:{sessionId:session, payload:{type:"transcript.final",
      request_id:"manual-request", transcript:"Hidden hint", segments:[{...segment, transcript:"Hidden hint"}]}}});
    const beforeExpirySweep = await service.events(owner, meetingId, session, 0);
    assert.equal(beforeExpirySweep.find(event => event.event_id === turns[0][0])?.transcript, "Hello");
    assert.doesNotMatch(JSON.stringify(beforeExpirySweep), /Hidden hint/);
    await assert.rejects(service.assign(owner,meetingId,session,{
      event_id:Number(hint.id),segment_index:0,expected_person_id:null,person_id:personId,
    }), {status:404});
    await db.assistantRequest.create({ data: {sessionId: session, requestId: "raw", hash: "raw", status: "completed", packet: { audio: "secret" }}});
    await db.assistantTurnEmbedding.create({ data: {sessionId: session, requestId: "raw", model: "v1", embedding: [1]}});
    await db.assistantAudioFrame.create({ data: {sessionId: session, requestId: "raw", seq: 0, sampleRate: 16000, audio: "secret"}});
    await db.assistantEvent.create({ data: {sessionId: session, payload: {type: "debug", debug: "excluded"}}});
    assert.doesNotMatch(JSON.stringify(await service.events(owner, meetingId, session, 0)), /old hint|confidential source|embedding/);
    const worker = new AssistantService(db, {} as WhisperService, {} as OpenRouterService, new AppConfigService());
    try {
      await worker.onModuleInit();
      await worker["retentionSweep"];
      await assert.rejects(worker.get(owner, session), {status: 404});
      assert.equal(await db.assistantRequest.count({where:{sessionId:session}}), 0);
      assert.equal(await db.assistantTurnEmbedding.count({where:{sessionId:session}}), 0);
      assert.equal(await db.assistantAudioFrame.count({where:{sessionId:session}}), 0);
      const retained = await db.assistantEvent.findMany({where:{sessionId:session}, select:{payload:true}});
      assert.equal(retained.length, 6);
      assert.doesNotMatch(JSON.stringify(retained), /private_debug|excluded|old hint|confidential source/);
      assert.equal((await db.query("SELECT 1 FROM knowledge_call_evidence WHERE meeting_id=$1::uuid", [meetingId])).rows.length, 0);
    } finally { await worker.onModuleDestroy(); }
    const events = () => service.events(owner, meetingId, session, 0);
    const change = (event_id: number, extra = {}, userId = owner) => service.assign(userId, meetingId, session, {
      event_id, segment_index: 0, expected_person_id: null, person_id: personId, ...extra,
    });
    assert.equal((await service.sessions(owner, meetingId)).sessions.length, 2);
    assert.equal((await events()).length, 6);
    assert.doesNotMatch(JSON.stringify(await events()), /private_debug/);
    await assert.rejects(service.sessions(outsider, meetingId), { status: 404 });
    await assert.rejects(service.events(outsider, meetingId, session, 0), { status: 404 });
    await assert.rejects(change(turns[0][0], {}, outsider), { status: 404 });
    await assert.rejects(change(turns[3][0]), { status: 404 });
    await assert.rejects(change(turns[0][0], { person_id: outsider }), { status: 404 });
    await change(turns[0][0]);
    const assigned = async () => (await events()).filter(e => (e.segments as { person_id?: string }[] | undefined)?.[0]?.person_id).length;
    assert.equal(await assigned(), 2);
    await assert.rejects(change(turns[1][0], { scope: "guest", expected_count: 3 }), { status: 409 });
    assert.equal(await assigned(), 2);
    await change(turns[1][0], { scope: "guest", expected_count: 2 });
    assert.equal(await assigned(), 6);
    assert.doesNotMatch(JSON.stringify(await service.events(owner, meetingId, otherSession, 0)), /person_id/);
    for (const status of ["queued", "processing"]) {
      await db.meetingReport.update({where: {id: report.id}, data: {status}});
      await assert.rejects(change(turns[1][0]), {status: 409});
    }
    await db.meetingReport.update({where: {id: report.id}, data: {status: "ready", confirmedAt: new Date()}});
    await assert.rejects(change(turns[1][0]), {status: 409});
    await db.meetingReport.update({where: {id: report.id}, data: {confirmedAt: null}});
    await db.meeting.update({where: {id: meetingId}, data: {retainTranscript: false}});
    assert.doesNotMatch(JSON.stringify(await events()), /segments|Hello/);
    await assert.rejects(change(turns[1][0]), {status: 409});
    await db.meeting.update({where: {id: meetingId}, data: {retainTranscript: true}});
    await db.assistantEvent.update({where:{id:BigInt(turns[1][0])},data:{payload:{type:"transcript.final",redacted:true}}});
    await assert.rejects(change(turns[1][0]), {status:404});
  } finally {
    await db.appUser.deleteMany({where:{id:owner}});
    await db.$disconnect();
  }
});

test("expired transcripts follow report readiness and release archives on failure or lease expiry", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const owner = randomUUID(), meetingId = randomUUID();
  const sessionIds = [randomUUID(), randomUUID()];
  try {
    await db.appUser.create({data:{id:owner,name:"Owner"}});
    await db.meeting.create({data:{id:meetingId,userId:owner,title:"Discussion",type:"negotiation",status:"ended",
      goals:[{id:randomUUID(),text:"Review",status:"open"}],retainTranscript:true}});
    await db.meetingReport.create({data:{id:randomUUID(),meetingId,status:"failed"}});
    for (const [i,id] of sessionIds.entries()) {
      await db.assistantSession.create({data:{id,userId:owner,meetingId,expiresAt:new Date(0),status:"closed",transcriptArchived:i===1}});
      await db.assistantEvent.create({data:{sessionId:id,payload:{type:"transcript.final",request_id:"normal",transcript:"Private text"}}});
    }
    await expireAssistantSessions(db);
    assert.equal(await db.assistantSession.count({where:{id:{in:sessionIds}}}),0);
    assert.equal(await db.assistantEvent.count({where:{sessionId:{in:sessionIds}}}),0);

    await db.meetingReport.update({where:{meetingId},data:{status:"queued"}});
    const queued = await db.assistantSession.create({data:{id:randomUUID(),userId:owner,meetingId,
      expiresAt:new Date(0),status:"closed"}});
    const turn = await db.assistantEvent.create({data:{sessionId:queued.id,
      payload:{type:"transcript.final",request_id:"pending",transcript:"Waiting for report"}}});
    await expireAssistantSessions(db);
    assert.ok(await db.assistantEvent.findUnique({where:{id:turn.id}}));
    await db.meetingReport.update({where:{meetingId},data:{status:"processing",updatedAt:new Date()}});
    await expireAssistantSessions(db);
    assert.ok(await db.assistantEvent.findUnique({where:{id:turn.id}}));
    await db.meetingReport.update({where:{meetingId},data:{updatedAt:new Date(0)}});
    await expireAssistantSessions(db);
    assert.equal(await db.assistantSession.findUnique({where:{id:queued.id}}),null);
    assert.equal(await db.assistantEvent.findUnique({where:{id:turn.id}}),null);
  } finally {
    await db.appUser.deleteMany({where:{id:owner}});
    await db.$disconnect();
  }
});

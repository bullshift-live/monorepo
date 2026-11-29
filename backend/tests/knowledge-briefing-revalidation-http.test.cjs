require("reflect-metadata");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");

test("cached briefings recheck all GBrain inputs and source preparation replaces stale ready rows", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  const {DatabaseService} = require("../dist/database/database.service");
  const {MeetingBriefingService} = require("../dist/meetings/meeting-briefing.service");
  const {MeetingReportService} = require("../dist/meetings/meeting-report.service");
  const {KnowledgeService} = require("../dist/knowledge/knowledge.service");
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const userId = randomUUID(), meetingId = randomUUID(), connectionId = randomUUID();
  t.after(async () => {
    try { await db.appUser.deleteMany({where:{id:userId}}); } finally { await db.$disconnect(); }
  });
  await db.appUser.create({data:{id:userId,name:"Owner"}});
  const person = await db.person.create({data:{id:randomUUID(),userId,name:"Guest"}});
  await db.meeting.create({data:{id:meetingId,userId,title:"Budget",type:"negotiation",goals:[{text:"Review budget"}]}});
  await db.mcpConnection.create({data:{id:connectionId,userId,name:"KB",serverUrl:"https://example.test",status:"connected"}});
  const page = await db.knowledgeItem.create({data:{userId,kind:"gbrain",title:"Budget",connectionId,pageRef:"page"}});
  const decision = await db.knowledgeItem.create({data:{userId,kind:"decision",personId:person.id,title:"Budget",sourceId:page.id}});
  let pageText = "Budget for delivery was confirmed";
  let outage = false;
  let duringRead;
  const gbrain = {readPage:async () => {
    if (outage) throw new Error("Transient upstream outage");
    if (duringRead) {
      const revoke = duringRead;
      duringRead = undefined;
      await revoke();
    }
    return pageText ? {id:"page",locator:"page",text:pageText,title:"Budget"} : null;
  }};
  const knowledge = new KnowledgeService(db,gbrain,{search:async () => [],searchMailbox:async () => []});
  const model = {async *complete() {
    yield {event:"token",data:{text:JSON.stringify({
      key_arguments:[{text:"Generated from the source",source_ids:[]}],
      expected_objections:[],questions:[],red_lines:[],
    })}};
  }};
  const briefings = new MeetingBriefingService(db,model,{collect:async()=>[]},
    {search:async()=>({hits:[],status:"ready"})},{search:async()=>[],searchMailbox:async()=>[]},knowledge);
  // Control claims explicitly to observe the persisted cache before and after preparation.
  t.mock.method(briefings,"wake",()=>{});
  const get = () => briefings.get(userId,meetingId);
  const prepare = () => briefings.prepare(userId,meetingId,{forSuggestion:true});
  for (const [item, invalidate] of [
    [page, async()=>{ pageText = ""; }],
    [decision, async()=>{ pageText = "Budget changed"; }],
    [page, async()=>{
      duringRead = () => db.mcpConnection.update({where:{id:connectionId},data:{status:"reauthorization_required"}});
    }],
  ]) {
    pageText = "Budget for delivery was confirmed";
    await knowledge.replace(userId,meetingId,{ids:[item.id]});
    await db.meetingBriefing.deleteMany({where:{meetingId}});
    const started = await prepare();
    await briefings.runOne();
    assert.equal((await get()).status,"ready");
    outage = true;
    await assert.rejects(get(), error => error.getStatus() === 503);
    await assert.rejects(prepare(), error => error.getStatus() === 503);
    outage = false;
    assert.equal((await prepare()).briefing_id, started.briefing_id);
    await invalidate();
    if (item.id === decision.id) {
      const reportMeeting = await db.meeting.create({data:{id:randomUUID(),userId,title:"Follow-up",type:"negotiation",goals:[{id:"g1",text:"Follow up"}]}});
      await knowledge.replace(userId,reportMeeting.id,{ids:[item.id]});
      const cached = await db.meetingBriefing.findUniqueOrThrow({where:{meetingId}});
      await db.meetingBriefing.create({data:{id:randomUUID(),meetingId:reportMeeting.id,status:"ready",payload:{
        ...cached.payload, sources:[{id:"K1",excerpt:"Revoked budget quote"}],
      }}});
      const session = await db.assistantSession.create({data:{id:randomUUID(),userId,meetingId:reportMeeting.id,status:"closed"}});
      await db.assistantEvent.create({data:{sessionId:session.id,payload:{type:"transcript.final",transcript:"We met."}}});
      let sources;
      const reports = new MeetingReportService(db,{async *complete(input) {
        sources = JSON.parse(input).untrusted_briefing_sources;
        yield {event:"token",data:{text:JSON.stringify({summary:"Met.",commitments:[],disputed_points:[],goal_statuses:[],
          follow_up_draft:"",counterparty_behavior_observations:""})}};
      }},knowledge);
      await reports.end(userId,reportMeeting.id);
      await reports.runOne();
      assert.deepEqual(sources,[]);
    }
    // Repeating the source workflow first must work even if nobody previously fetched the stale cache.
    const next = await prepare();
    assert.equal(next.status,"processing");
    assert.ok(next.briefing_id && next.briefing_id !== started.briefing_id);
    assert.equal((await get()).briefing,undefined);
  }
});

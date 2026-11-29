require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");

test("library permissions, meeting selection, rule triggers and evidence attribution", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  process.env.OPENROUTER_API_KEY = "";
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { KnowledgeService } = require("../dist/knowledge/knowledge.service");
  const { KnowledgeGbrainService } = require("../dist/knowledge/knowledge-gbrain.service");
  const { briefingContext, parseBriefing } = require("../dist/meetings/briefing-content");
  const { parseMeetingHint } = require("../dist/assistant/meeting-hints");
  const app = await NestFactory.create(AppModule, { logger: false, abortOnError: false });
  const db = app.get(DatabaseService);
  const ids = [];
  t.after(async () => {
    try { await db.appUser.deleteMany({ where: { id: { in: ids } } }); }
    finally { await app.close(); }
  });
  await app.listen(0, "127.0.0.1");
  const base = await app.getUrl();
  async function login() {
    const login = await app.get(AuthService).authenticateIdentity({ provider: "telegram", subject: randomUUID(), name: "Knowledge test" });
    ids.push(login.user.id);
    return login;
  }
  const owner = await login();
  const other = await login();
  const userId = owner.user.id;
  async function request(method, path, body, token = owner.access_token) {
    const res = await fetch(base + "/api/" + path, {
      method, headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json() };
  }
  assert.equal((await request("GET", "knowledge", undefined, "invalid")).status, 401);
  const person = await db.person.create({ data: { id: randomUUID(), userId, name: "Sam" } });
  const meeting = () => db.meeting.create({ data: { id: randomUUID(), userId, title: "Budget", type: "negotiation",
    goals: [{text:"Discuss budget"}], personId: person.id } });
  const first = await meeting();
  const second = await meeting();
  const doc = (text) => db.knowledgeItem.create({ data: { userId, title: "Pricing.txt", kind: "document",
    passages: { create: { ordinal: 0, text, location: "Line 1" } } } });
  const selected = await doc("The budget is 50");
  await doc("Hidden budget is 70");
  const rule = (await request("POST", "knowledge", { kind: "rule", title: "Ask about billing", person_id: person.id, condition: "request" })).body;
  const starting = (await request("POST", "knowledge", { kind: "rule", title: "Introduce the team", person_id: person.id, condition:"start" })).body;
  const price = (await request("POST", "knowledge", { kind: "rule", title: "Clarify discounts", condition:"price" })).body;
  const scope = (await request("POST", "knowledge", { kind: "rule", title: "Confirm delivery", condition:"scope" })).body;
  const decision = (await request("POST", "knowledge", { kind: "decision", title: "Unverified", person_id: person.id, date: "2026-11-20" })).body;
  const sourced = (await request("POST", "knowledge", { kind: "decision", title: "Budget agreed", source_id: selected.id, person_id: person.id, date: "2026-11-20" })).body;
  const path = m => "meetings/" + m.id + "/knowledge-sources";
  const replace = (m, ids) => request("PUT", path(m), { ids });
  const retrieve = (m, mode = "manual") => app.get(KnowledgeService).retrieve(userId, m.id, "budget", mode, true, AbortSignal.timeout(5000));
  assert.deepEqual((await request("GET", path(first))).body.ids, []);
  assert.deepEqual(await retrieve(first), []);
  assert.equal((await request("GET", "knowledge/" + selected.id, undefined, other.access_token)).status, 404);
  assert.equal((await request("GET", path(first), undefined, other.access_token)).status, 404);
  assert.deepEqual((await request("GET", "knowledge", undefined, other.access_token)).body.items, []);
  const foreign = await db.knowledgeItem.create({ data: { userId: other.user.id, title: "Foreign", kind: "document" } });
  assert.equal((await request("POST", "knowledge", {kind:"decision", title:"Leak", person_id:person.id,
    date:"2026-11-20", source_id:foreign.id})).status,404);
  assert.equal((await request("PATCH", "knowledge/"+foreign.id, {enabled:false})).status,404);
  assert.equal((await replace(first, [selected.id, rule.id, decision.id, sourced.id])).status, 200);
  assert.equal((await replace(first, [foreign.id])).status, 404);
  assert.equal((await replace(first, [selected.id, selected.id])).status, 400);
  assert.equal((await replace(first, Array.from({length: 11}, () => randomUUID()))).status, 400);
  assert.deepEqual((await request("GET", path(first))).body.ids, [selected.id, rule.id, decision.id, sourced.id]);
  const race = await Promise.all([replace(second,[starting.id]),replace(second,[price.id,scope.id])]);
  assert.ok(race.every(result => result.status === 200));
  const saved = (await request("GET", path(second))).body.ids.join(",");
  assert.ok([starting.id,[price.id,scope.id].join(",")].includes(saved));
  await replace(second,[starting.id,price.id,scope.id]);
  const auto = (query, firstTurn) => app.get(KnowledgeService).retrieve(userId, second.id, query, "automatic", firstTurn, AbortSignal.timeout(5000));
  assert.deepEqual((await auto("Цена",true)).map(hit=>hit.item_id),[starting.id,price.id]);
  assert.deepEqual((await auto("Requirements",false)).map(hit=>hit.item_id),[scope.id]);
  await db.meeting.update({where:{id:second.id},data:{personId:null}});
  assert.deepEqual(await auto("hello",true),[]);
  await replace(second, [selected.id]);
  assert.equal((await retrieve(second))[0].excerpt, "The budget is 50");
  const hits = await retrieve(first);
  assert.deepEqual(hits.map(h => h.item_id), [selected.id, rule.id, sourced.id]);
  assert.equal(hits[2].source_id, selected.id);
  assert.equal(hits[2].locator, "Line 1");
  await db.knowledgePassage.create({data:{itemId:selected.id,ordinal:1,text:"Completely unrelated paragraph",location:"Line 2"}});
  const longPassage = "An unrelated sentence. ".repeat(50) + "Milestone due in November";
  await db.knowledgePassage.create({data:{itemId:selected.id,ordinal:2,text:longPassage,location:"Line 3"}});
  const milestone = await app.get(KnowledgeService).retrieve(userId, second.id, "milestone", "automatic", false, AbortSignal.timeout(5000));
  assert.equal(milestone.length,1);
  assert.match(milestone[0].excerpt,/Milestone due in November/);
  assert.equal(milestone[0].locator,"Line 3");
  assert.deepEqual(await app.get(KnowledgeService).retrieve(userId,second.id,"astronomy","automatic",false,AbortSignal.timeout(5000)),[]);
  const prep = await retrieve(first, "briefing");
  assert.deepEqual(prep.map(h => h.item_id), [selected.id, sourced.id]);
  const context = briefingContext(first, [], { hits: [], status: "ready" }, [], [], prep);
  const sections = { key_arguments: [{text: "Budget is 50", source_ids:["knowledge_1"]}], expected_objections:[], questions:[], red_lines:[] };
  assert.equal(parseBriefing(JSON.stringify(sections), context).sources[0].item_id, selected.id);
  const hint = parseMeetingHint(JSON.stringify({hint:{type:"fact_check",text:"Budget is 50",source_ids:["knowledge_1"],goal_id:null}}),
    {types:["fact_check"],goals:[],sources:context.sources,mode:"manual",language:"en",now:new Date()});
  assert.equal(hint.sources[0].source_id, selected.id);
  assert.equal((await request("PATCH", "knowledge/" + selected.id, { enabled:false })).status, 200);
  assert.deepEqual(await retrieve(second), []);
  assert.deepEqual((await retrieve(first)).map(h => h.item_id), [rule.id]);
  assert.deepEqual((await request("GET", path(second))).body.ids, [selected.id]);
  const conn = await db.mcpConnection.create({data:{id:randomUUID(),userId,name:"Test",serverUrl:"https://example.test",status:"connected"}});
  const page = await db.knowledgeItem.create({data:{userId,kind:"gbrain",title:"Selected page",connectionId:conn.id,pageRef:"page_1"}});
  const readPage = t.mock.method(app.get(KnowledgeGbrainService), "readPage", async (owner, connection, page) => {
    assert.deepEqual([owner,connection,page],[userId,conn.id,"page_1"]);
    return {id:page,locator:"terms",title:"Selected page",text:"Current budget terms"};
  });
  await replace(second, [page.id]);
  assert.equal((await retrieve(second))[0].excerpt, "Current budget terms");
  const beforeDisconnect = await retrieve(second);
  await db.mcpConnection.update({where:{id:conn.id},data:{status:"reauthorization_required"}});
  assert.deepEqual(await app.get(KnowledgeService).authorized(userId,second.id,beforeDisconnect), []);
  assert.deepEqual(await retrieve(second), []);
  assert.equal(readPage.mock.callCount(), 2);
  const ten = await db.knowledgeItem.createManyAndReturn({ data:Array.from({length:10}, (_, i) =>
    ({userId,kind:"rule",title:"Rule "+i,condition:"request"})) });
  assert.equal((await replace(second, ten.map(item => item.id))).status,200);
  assert.equal((await request("GET", path(second))).body.ids.length,10);
  await db.meeting.update({where:{id:second.id},data:{status:"ended"}});
  assert.equal((await replace(second, [])).status, 409);
});

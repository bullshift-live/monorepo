import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { MemoryStore } from "../src/memory/memory-store";
import { MemoryChatService } from "../src/memory/memory-chat.service";
import { MemoryAnswerService } from "../src/memory/memory-answer.service";
import { evidenceFingerprint, Evidence } from "../src/memory/memory.types";

const source: Evidence = { id: "local:doc", kind: "document", title: "Phase agreement", quote: "SSO ships in phase two." };
const dbUrl = process.env.MCP_TEST_DATABASE_URL;

test("model output must cite supplied evidence on every claim", async () => {
  let result: unknown = { mode: "answer", claims: [{ text: "Phase two.", citations: [1] }] };
  const model = new MemoryAnswerService({ completeJson: async () => result } as never, { openRouterModel: "test" } as never);
  assert.deepEqual(await model.answer("Which phase?", "en", [], [source]), [{ text: "Phase two.", citations: [source.id] }]);
  result = { mode: "clarify", claims: [{ text: "Which project?", citations: [1] }] };
  assert.deepEqual(await model.answer("The demo?", "en", [], [source]), [{kind:"clarification",text:"Which project?",citations:[source.id]}]);
  result = { mode: "clarify", claims: [] };
  await assert.rejects(model.answer("The demo?", "en", [], [source]));
  result = { mode: "answer", claims: [{ text: "Unsupported.", citations: [2] }] };
  await assert.rejects(model.answer("Which phase?", "en", [], [source]));
  result = { mode: "answer", claims: [{ text: "Unsupported.", citations: [] }] };
  await assert.rejects(model.answer("Which phase?", "en", [], [source]));
});

test("behavior questions retain an observed portrait citation when the setting is undocumented", async () => {
  const model = new MemoryAnswerService({completeJson: async () => ({mode:"answer",claims:[]})} as never,{openRouterModel:"test"} as never);
  const observed = {...source,id:"local~portrait:example~0~hash",kind:"telegram",title:"Alex · behavior"};
  const answer = (sources: Evidence[]) => model.answerBehavior("Как ведёт переговоры?", "en", [], sources, "Alex", "ru");
  assert.deepEqual((await answer([observed]))[0].citations,[observed.id]);
  assert.deepEqual(await answer([{...observed,title:"Alex · hypothesis"},source]),[]);
});

test("threads are account-bound, retriable and withhold answers after revocation", {skip: !dbUrl}, async () => {
  const db = new DatabaseService({datasourceUrl: dbUrl});
  const owner = randomUUID(), other = randomUUID(), thread = randomUUID(), request = randomUUID();
  const contact = randomUUID();
  const store = new MemoryStore(db);
  const secondary = { ...source, id: "local:secondary", title: "Review notes" };
  let available = true, secondaryAvailable = true, modelCalls = 0;
  const local = {
    overview: async () => [],
    search: async () => available && secondaryAvailable ? [source, ...(secondaryAvailable ? [secondary] : [])] : [],
    resolve: async (_owner: string, _person: string | null, refs: Evidence[]) => available ? [source, ...(secondaryAvailable ? [secondary] : [])].filter(s => refs.some(ref => ref.id === s.id)) : [],
  };
  const remote = { search: async () => ({ sources: [], incomplete: false }), resolve: async () => [] };
  const model = {
    query: async (q: string) => ({local: q, external: q}),
    answer: async () => { modelCalls++; return [{ text: "Phase two.", citations: [source.id] }]; },
  };
  const chat = new MemoryChatService(store, local as never, remote as never, model as never);
  const body = {request_id: request, question: "When is SSO?", language: "en"};
  try {
    await db.appUser.createMany({data:[{id:owner,name:"Test Alice"},{id:other,name:"Test Bob"}]});
    await db.person.create({data:{id:contact,userId:other,name:"Test person"}});
    assert.equal((await chat.send(owner, thread, body)).turns[0].claims[0].text, "Phase two.");
    assert.equal((await chat.send(owner, thread, body)).turns.length, 1);
    assert.equal(modelCalls, 1);
    await assert.rejects(chat.send(owner, thread, {...body, question:"changed"}), /request/i);
    await assert.rejects(chat.detail(other, thread), /not found/i);
    await assert.rejects(chat.send(other, thread, body), /not found/i);
    await assert.rejects(chat.send(owner, randomUUID(), {...body,person_id:contact}), /not found/i);
    assert.equal((await chat.list(other,null)).threads.length,0);
    assert.deepEqual((await chat.detail(owner,thread)).turns[0].sources.map(s => s.id), [source.id]);
    secondaryAvailable = false;
    assert.equal((await chat.detail(owner,thread)).turns[0].status, "withheld");
    const followup = await chat.send(owner, thread, {...body, request_id:randomUUID(), question:"What about the phase?"});
    assert.equal(followup.turns[0].status,"withheld");
    assert.deepEqual(followup.turns[0].sources,[]);
    assert.deepEqual(followup.turns[1].sources.map(s => s.id),[source.id]);
    available=false;
    const turn=(await chat.detail(owner,thread)).turns[0];
    assert.equal(turn.status,"withheld");
    assert.deepEqual(turn.claims,[]);
    assert.deepEqual(turn.sources,[]);
    assert.equal((await chat.send(owner,thread,{...body,request_id:randomUUID(),question:"Which date?"})).turns[2].status,"no_evidence");
    assert.equal(modelCalls,2);
    assert.notEqual(evidenceFingerprint({...source, quote:"Edited"}), evidenceFingerprint(source));
  } finally {
    await db.appUser.deleteMany({where:{id:{in:[owner,other]}}});
    await db.$disconnect();
  }
});

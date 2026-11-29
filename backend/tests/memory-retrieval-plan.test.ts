import "reflect-metadata";
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryAnswerService } from "../src/memory/memory-answer.service";

test("first-turn plans keep private expansions local and reject unknown routes", async () => {
  const question = "Что можешь сказать о Андрее как о человеке? Что ему свойственно?";
  const plan = {intent:"contact_profile",contact:"Андрей",variants:["Andrei","Andrey"],focus:"behavior",local:"Описать привычки Андрея",external:"Андрее secret"};
  const model = new MemoryAnswerService({completeJson:async (_:string,json:string) => {
    assert.deepEqual(JSON.parse(json),{conversation:[],question,contact_scoped:false});
    return plan;
  }} as never,{openRouterModel:"test"} as never);
  assert.deepEqual(await model.query(question,[]),{...plan,external:""});
  plan.intent = "workspace";
  assert.equal((await model.query(question,[])).external,"Андрее");
  plan.local = "";
  await assert.rejects(model.query(question,[]));
  plan.intent = "clarify";
  assert.equal((await model.query(question,[])).intent,"clarify");
  plan.intent = "unsupported";
  await assert.rejects(model.query(question,[]));
});

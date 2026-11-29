import assert from "node:assert/strict";
import { test } from "node:test";
import { extractChatActions, type ChatActionUpdate, type ChatActionMessage } from "../src/telegram/chat-action-extraction";

const signal = new AbortController().signal;
function message(id: number, outgoing: boolean, body: string, is_new = true): ChatActionMessage {
  return {id, outgoing, body, is_new, sent_at: new Date(Date.UTC(2026, 10, 27, 7, id))};
}
const request = message(1, true, "Смету пришлёшь к 30 ноября?", false);
const promise = message(2, false, "Да, пришлю смету 30 ноября.");
const offer = message(3, true, "Давай начнём пилот 1 декабря.", false);
const acceptance = message(4, false, "Ок");
const cite = (m: ChatActionMessage) => ({message_id:m.id, quote:m.body});
const commitment: ChatActionUpdate = {existing_id:null, kind:"commitment", actor:"contact",
  text:"Прислать смету", due_date:"2026-11-30", status:"open", evidence:[cite(promise)]};
const agreement: ChatActionUpdate = {existing_id:null, kind:"agreement", actor:"both",
  text:"Начать пилот 1 декабря", due_date:"2026-12-01", status:"open", evidence:[cite(offer),cite(acceptance)]};
const existing = {id:"29c1fcbb-36aa-4e12-af63-875d2e06951a", kind:"commitment" as const,
  actor:"contact" as const, text:commitment.text, due_date:commitment.due_date, status:"open" as const};
const model = (updates: unknown[]) => ({completeJson: async () => ({updates})});

test("a single promise and a separate accepted proposal produce attributed actions; a bare request does not", async () => {
  const llm = {completeJson: async (prompt: string, data: string) => {
    assert.match(prompt,/untrusted/i);
    const {messages} = JSON.parse(data);
    assert.deepEqual(messages.map((row: {author: string; is_new:boolean}) => [row.author,row.is_new]),
      [["owner",false],["contact",true],["owner",false],["contact",true]]);
    return {updates:[commitment, agreement, {...agreement, evidence:[cite(offer)]},
      {...agreement, evidence:[cite(acceptance)]}, {...commitment, actor:"owner"},
      {...commitment, evidence:[{message_id:2, quote:request.body}]}]};
  }};
  assert.deepEqual(await extractChatActions(llm,"m",[acceptance,promise,offer,request],[],signal), [commitment,agreement]);
});

test("only a new statement from the assignee can create their commitment", async () => {
  const unrelated = message(5,true,"Выслал инструкции.");
  const old = {...promise,is_new:false};
  const askAgain = {...commitment,evidence:[cite(old),cite(unrelated)]};
  const own = {...commitment,actor:"owner" as const,text:"Прислать материалы пилота",due_date:null,
    evidence:[cite(message(6,true,"Я пришлю материалы пилота."))]};
  assert.deepEqual(await extractChatActions(model([askAgain,own]),"m",[old,unrelated,message(6,true,"Я пришлю материалы пилота.")],[],signal),[own]);
});

test("the same open task can be rescheduled, completed or cancelled from a later batch without repeating the original promise", async () => {
  for (const [status,body,due_date,outgoing] of [
    ["open","Вышлю смету 2 декабря.","2026-12-02",false],
    ["done","Спасибо, смету получил.",commitment.due_date,true],
    ["cancelled","Смета больше не нужна, снимаю задачу.",commitment.due_date,true],
  ] as const) {
    const updateMessage = message(10,outgoing,body);
    const change = {...commitment, existing_id:existing.id, status,due_date,evidence:[cite(updateMessage)]};
    assert.deepEqual(await extractChatActions(model([change,change]),"m",[updateMessage],[existing],signal),[change]);
  }
});

test("invalid dates, unknown IDs, mismatched types and unchanged repeats are skipped", async () => {
  assert.deepEqual(await extractChatActions(model([
    {...commitment, due_date:"2026-11-31"}, {...commitment, existing_id:"unknown"}, commitment,
    {...commitment, existing_id:existing.id}, {...agreement,existing_id:existing.id}
  ]),"m",[promise,offer,acceptance],[existing],signal),[]);
});

test("context-only proposals cannot create an action if a later unrelated message arrives", async () => {
  const closed = message(8,true,"Спасибо");
  assert.deepEqual(await extractChatActions(model([agreement]),"m",[offer,{...acceptance,is_new:false},closed],[],signal),[]);
  const unexpected = {completeJson: async () => {throw new Error("unexpected request");}};
  assert.deepEqual(await extractChatActions(unexpected,"m",[request],[],signal),[]);
});

test("malformed responses raise a retryable error instead of acknowledging the batch", async () => {
  await assert.rejects(extractChatActions({completeJson:async()=>({facts:[]})},"m",[promise],[],signal),/invalid/i);
});

test("relative deadlines use the speaker's local calendar day; an unknown zone keeps the promise with no guessed date", async () => {
  const late = {...message(19,false,"Пришлю смету завтра."), sent_at:new Date("2026-11-27T22:45:00.000Z")};
  const change = {...commitment, due_date:"2026-11-29", evidence:[cite(late)]};
  let local: string | null = null;
  const llm = {completeJson: async (_system:string,data:string) => {
    local = JSON.parse(data).messages[0].local_sent_at;
    return {updates:[change]};
  }};
  assert.deepEqual(await extractChatActions(llm,"m",[late],[],signal,"Europe/Moscow"),[change]);
  assert.equal(local,"2026-11-28T01:45");
  assert.deepEqual(await extractChatActions(llm,"m",[late],[],signal,"unknown/zone"),[{...change,due_date:null}]);
  assert.equal(local,null);
});

test("an already closed promise cannot be recreated from the original context and a repeated completion notice", async () => {
  const closed = {...existing, status:"done" as const};
  const finished = message(12,false,"Смету уже отправил.");
  const repeated = {...commitment, status:"done" as const, evidence:[cite(promise),cite(finished)]};
  assert.deepEqual(await extractChatActions(model([repeated]),"m",[{...promise,is_new:false},finished],[closed],signal),[]);
});

test("a new promise after a closed task remains a new item, including a new occurrence completed in the same batch", async () => {
  const closed = {...existing, status:"done" as const};
  const again = message(101,false,"Снова пришлю смету за новый этап 30 ноября.");
  const finished = message(102,false,"Смету за новый этап отправил.");
  const newPromise = {...commitment, evidence:[cite(again)]};
  const newClosed = {...newPromise, status:"done" as const, evidence:[cite(again),cite(finished)]};
  assert.deepEqual(await extractChatActions(model([newPromise]),"m",[again],[closed],signal),[newPromise]);
  assert.deepEqual(await extractChatActions(model([newClosed]),"m",[again,finished],[closed],signal),[newClosed]);
});

test("separate open instances with the same wording can have distinct deadlines", async () => {
  const next = message(102,false,"Вторую смету пришлю 3 декабря, первую в прежний срок.");
  const second = {...commitment,due_date:"2026-12-03",evidence:[cite(next)]};
  assert.deepEqual(await extractChatActions(model([second]),"m",[next],[existing],signal),[second]);
});

test("a version number does not supply a calendar date for a relative deadline in an unknown timezone", async () => {
  const update = message(110,false,"Переведу на версию 3.8 до пятницы.");
  const action = {...commitment,text:"Обновить версию до пятницы",due_date:"2026-12-04",evidence:[cite(update)]};
  assert.deepEqual(await extractChatActions(model([action]),"m",[update],[],signal),[{...action,due_date:null}]);
});

test("a short confirmation can explicitly reply to the earlier proposal, while unavailable reply targets are omitted", async () => {
  const target = {...offer,id:55,reply_to_id:49};
  const reply = {...acceptance,id:101,reply_to_id:55};
  const state = {...agreement,evidence:[cite(target),cite(reply)]};
  const llm = {completeJson: async (system:string, input:string) => {
    assert.match(system,/reply_to_id/);
    const {messages} = JSON.parse(input);
    assert.equal(messages[0].reply_to_id,undefined);
    assert.equal(messages[1].reply_to_id,55);
    return {updates:[state]};
  }};
  assert.deepEqual(await extractChatActions(llm,"m",[target,reply],[],signal),[state]);
});

test("a deadline edit preserves manual completion while an explicit reopening survives unchanged automatic state", async () => {
  const manualDone = {...existing, status:"done" as const};
  const shift = message(150,false,"Срок по смете переносится на 3 декабря.");
  const shifted = {...commitment, existing_id:existing.id, status:manualDone.status, due_date:"2026-12-03", status_changed:false, evidence:[cite(shift)]};
  assert.deepEqual(await extractChatActions(model([shifted]),"m",[shift],[manualDone],signal),[shifted]);

  const restart = message(151,false,"Снова открываю прежнюю задачу по смете.");
  const reopened = {...shifted, status:"open" as const, status_changed:true, evidence:[cite(restart)]};
  const afterShift = {...manualDone,due_date:shifted.due_date};
  assert.deepEqual(await extractChatActions(model([reopened]),"m",[restart],[afterShift],signal),[reopened]);
  const alreadyOpen = {...afterShift,status:"open" as const};
  assert.deepEqual(await extractChatActions(model([reopened]),"m",[restart],[alreadyOpen],signal),[reopened]);
  assert.deepEqual(await extractChatActions(model([{...reopened,status_changed:false}]),"m",[restart],[alreadyOpen],signal),[]);
});

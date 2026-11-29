import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import { OpenRouterContextLengthError } from "../src/llm/openrouter.service";
import { composeTelegramReply } from "../src/telegram/telegram-reply-context";

test("reply keeps history from before the monthly portrait, attributed style and the selected target across chunking", async () => {
  const requests: (Parameters<Parameters<typeof composeTelegramReply>[3]>[1] & {task:string})[] = [];
  async function* archive() {
    for (let id=1; id<=90; id++) yield {id, speaker:id%2?"contact":"owner", text:"a".repeat(100), sent_at:"2024-01-01"};
  }
  const reply = await composeTelegramReply(archive(), {id:40, text:"Есть новости?"}, {notes:"project"}, async (task,input) => {
    requests.push({...input, task});
    return task==="summary" ? {summary:"Предыдущая история"} : {text:"Да, договорились."};
  }, 2048);
  assert.equal(reply,"Да, договорились.");
  assert.ok(requests.length>1);
  assert.deepEqual(requests.flatMap(r=>r.messages.map((m:{id:number})=>m.id)),Array.from({length:90},(_,i)=>i+1));
  assert.ok(requests.every(r=>r.target.id===40));
  assert.equal(requests.at(-1)?.previous_summary,"Предыдущая история");
  assert.equal((requests.at(-1)?.context as {notes:string}).notes,"project");
  assert.ok(requests.some(r=>r.messages.some((m:{speaker:string})=>m.speaker==="owner")));
});

test("provider context overflow summarizes smaller chunks and retains the conversation order", async () => {
  async function* history() {
    for (let id=1;id<=5;id++) yield {id,speaker:"owner",text:String(id),sent_at:"2026-01-01"};
  }
  const result=await composeTelegramReply(history(),{id:5,text:"5"},{},async (task,input) => {
    if (input.messages.length>2) throw new OpenRouterContextLengthError();
    const content=input.previous_summary+input.messages.map(m=>m.text).join("");
    return task==="summary" ? {summary:content} : {text:content};
  });
  assert.equal(result,"12345");
});

test("notification draft retains the owner's own wording to this recipient when recent chunks contain only incoming messages", async () => {
  async function* history() {
    yield {id:1,speaker:"owner",text:"Привет! Гляну чуть позже",sent_at:""};
    yield {id:2,speaker:"attachment",text:"Текст документа",sent_at:""};
    for (let id=3; id<12; id++) yield {id,speaker:"contact",text:"Добрый день!",sent_at:""};
  }
  await composeTelegramReply(history(), {id:11,text:"Добрый день!"}, {}, async (task,input) => {
    if (task==="reply") assert.deepEqual(input.owner_style_examples, ["Привет! Гляну чуть позже"]);
    return task==="reply" ? {text:"Привет!"} : {summary:"Обсудили время"};
  }, 160);
});

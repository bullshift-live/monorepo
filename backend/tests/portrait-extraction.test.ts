import assert from "node:assert/strict";
import { test } from "node:test";
import { extractPortraitFacts } from "../src/telegram/portrait-extraction";

const signal = new AbortController().signal;
const messages = Array.from({length: 32}, (_, id) => ({
  id, outgoing: id % 2 === 0, body: id % 2 === 0 ? "Я отвечаю за продажи." : `Когда нужен результат по задаче ${id}?`,
  sent_at: new Date(Date.UTC(2026, 1, 1, 6 + id * 4)), revision: "",
}));
const refs = [1, 31].map(message_id => ({message_id, quote: messages[message_id].body}));
const behavior = {kind: "behavior", topic_key: "сроки", text: "Перед началом работы уточняет срок.", evidence: refs};
const hypothesis = {...behavior, kind: "hypothesis", text: "Возможно, ему важно заранее понимать срок."};

test("a complete month is sent once, and only repeated, attributed, quote-backed observations survive", async () => {
  let calls = 0;
  const model = {completeJson: async (system: string, input: string) => {
    calls++;
    const rows = JSON.parse(input).messages;
    assert.deepEqual(rows.map((r: {id: number}) => r.id), messages.map(m => m.id));
    assert.equal(rows[0].author, "owner");
    assert.equal(rows[1].author, "contact");
    assert.match(system, /untrusted/i);
    return {facts: [behavior, hypothesis,
      {...behavior, topic_key: "разовое", evidence: [refs[0]]},
      {...behavior, topic_key: "дубль", evidence: [refs[0], refs[0]]},
      {...behavior, topic_key: "чужая_реплика", evidence: [refs[0], {message_id: 0, quote: messages[0].body}]},
      {...behavior, topic_key: "выдумка", evidence: [refs[0], {...refs[1], quote: "invented"}]}]};
  }};
  const facts = await extractPortraitFacts(model, "google/gemini-3.8-flash", [...messages].reverse(), signal);
  assert.equal(calls, 1);
  assert.deepEqual(facts, [{...behavior, message_id: 31}, {...hypothesis, message_id: 31}]);
});

test("several messages in one conversation do not prove a recurring pattern", async () => {
  const sameEpisode = messages.map((m,i) => ({...m, sent_at: new Date(messages[0].sent_at.getTime()+i*60000)}));
  assert.deepEqual(await extractPortraitFacts({completeJson: async () => ({facts:[behavior]})}, "m", sameEpisode, signal), []);
});

test("a rejected full request carries verified episodes and raw boundary messages to the final request", async () => {
  const source = messages.slice(0, 8);
  let calls = 0;
  const seen = new Set<number>();
  const topic = {...behavior, evidence: [1, 7].map(message_id => ({message_id, quote: source[message_id].body}))};
  const model = {completeJson: async (_system: string, input: string, options: {schemaName: string}) => {
    calls++;
    const part = JSON.parse(input);
    if (calls === 1) throw Object.assign(new Error("context exceeded"), {name: "OpenRouterContextLengthError"});
    for (const row of part.messages) seen.add(row.id);
    if (options.schemaName === "telegram_portrait_episodes") {
      return {episodes: [{text: "Контакт уточнил срок по первой задаче.", evidence: [topic.evidence[0]]}]};
    }
    assert.deepEqual(part.previous_episodes[0].evidence.map((e: {message_id: number}) => e.message_id), [1]);
    assert.ok(part.messages[0].id < 4);
    return {facts: [topic]};
  }};
  const result = await extractPortraitFacts(model, "m", source, signal);
  assert.ok(calls >= 3);
  assert.equal(seen.size, source.length);
  assert.deepEqual(result, [{...topic, message_id: 7}]);
});

test("other failures propagate; owner-only chats and empty profiles return no facts", async () => {
  let called = false;
  const bad = {completeJson: async () => {called = true; throw new Error("OpenRouter returned HTTP 429");}};
  assert.deepEqual(await extractPortraitFacts(bad, "m", [messages[0]], signal), []);
  assert.equal(called,false);
  await assert.rejects(extractPortraitFacts(bad, "m", messages, signal), /429/);
  await assert.rejects(extractPortraitFacts({completeJson: async () => ({})}, "m", messages, signal), /Invalid/);
  assert.deepEqual(await extractPortraitFacts({completeJson: async () => ({facts: []})}, "m", messages, signal), []);
});

test("an attachment reaches the model as context and cannot be quoted as a contact utterance", async () => {
  const attachment = {name: "photo", text: "Я решаю, какие сроки установить."};
  const source = messages.map(m => m.id === 31 ? {...m, attachment, body: ""} : m);
  const llm = {completeJson: async (_system: string, input: string) => {
    const last = JSON.parse(input).messages.at(-1);
    assert.deepEqual(last.attachment, attachment);
    assert.equal(last.text, "");
    return {facts: [{...behavior, evidence: [refs[0], {message_id: 31, quote: attachment.text}]}]};
  }};
  assert.deepEqual(await extractPortraitFacts(llm, "m", source, signal), []);
});

test("empty untranscribed voice messages neither reach the model nor connect independent text episodes", async () => {
  const start = Date.now();
  const source = [
    {...messages[1], sent_at:new Date(start)},
    {...messages[2], body:"", sent_at:new Date(start+30*60_000)},
    {...messages[31], sent_at:new Date(start+61*60_000)},
  ];
  const model = {completeJson: async (_system: string, input: string) => {
    const rows = JSON.parse(input).messages;
    assert.deepEqual(rows.map((r: {id:number}) => r.id), [1,31]);
    return {facts:[behavior]};
  }};
  assert.equal((await extractPortraitFacts(model, "m", source, signal)).length, 1);
});

test("large attachments count toward the window and every raw message is eventually delivered", async () => {
  const longSource = Array.from({length: 130}, (_,i) => ({
    ...messages[i % messages.length], id:i+1, sent_at:new Date(Date.UTC(2026,0,1,i)),
    attachment:{name:"report.txt",text:"ф".repeat(16_000)},
  }));
  const received = new Set<number>();
  let intermediate = 0, finals = 0;
  const llm = {completeJson: async (_system: string, input: string, options: {schemaName: string}) => {
    const part = JSON.parse(input);
    for (const row of part.messages) received.add(row.id);
    if (options.schemaName === "telegram_portrait_episodes") {
      intermediate++;
      return {episodes:[]};
    }
    finals++;
    return {facts:[]};
  }};
  await extractPortraitFacts(llm,"google/gemini-3.8-flash",longSource,signal);
  assert.ok(intermediate > 0);
  assert.equal(finals,1);
  assert.equal(received.size,longSource.length);
});

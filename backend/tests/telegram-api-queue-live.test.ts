import "reflect-metadata";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import { telegramApiQueue } from "../src/telegram/telegram-api-queue";
import { TelegramSessionStore } from "../src/telegram/telegram-session.store";
import { TelegramClientService } from "../src/telegram/telegram-client.service";
import {AssistantService} from "../src/assistant/assistant.service";
import {AppConfigService} from "../src/config/app-config.service";
import {DatabaseService} from "../src/database/database.service";
import {type OpenRouterService} from "../src/llm/openrouter.service";
import type {WhisperService} from "../src/transcription/whisper.service";
import {isolateTelegramWorkerDatabase} from "./telegram-worker-database";

const databaseUrl = isolateTelegramWorkerDatabase();


function latch() {
  let release!: () => void;
  const promise = new Promise<void>(resolve => { release = resolve; });
  return {promise, release};
}

async function eventually(check:()=>Promise<boolean>) {
  for (let i=0; i<100; i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for the live event");
}

function packet(index:number) {
  const pcm=Buffer.alloc(32000);
  for (let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(Math.round(4000*Math.sin(i*.1)),i);
  pcm.writeInt16LE(1000+index,0);
  return {request_id:"turn"+index,audio:pcm.toString("base64"),sample_rate:16000};
}

test("live transcripts and hints complete while 100 chat list requests share the same pool", {skip:!databaseUrl}, async t => {
  const pool = new URL(databaseUrl!);
  pool.searchParams.set("connection_limit","3");
  const db = new DatabaseService({datasourceUrl:pool.href});
  const owner = randomUUID();
  const phrase = "Когда можем проверить доставку?";
  const suggestion = "Уточните удобное время проверки доставки.";
  const stt = {transcribe:async () => phrase};
  const model = {isConfigured:()=>true, async *complete() {
    yield {event:"token",data:{text:JSON.stringify({hint:{type:"question",text:suggestion,turn_quote:phrase,goal_id:null,source_ids:[]}})}};
  }};
  const assistant = new AssistantService(db,stt as unknown as WhisperService,model as unknown as OpenRouterService,
    Object.assign(new AppConfigService(),{audioBackend:"whisper"}));
  t.after(async () => {await assistant.onModuleDestroy(); await db.$disconnect();});
  await db.appUser.create({data:{id:owner,name:"Test wearer"}});
  const telegram = new TelegramClientService(new TelegramSessionStore(db));
  const queue = telegramApiQueue(db);
  let dispatched = 0;
  const first = latch();
  t.mock.method(telegram,"listDialogsPage", async () => queue.run(() => {
    dispatched++;
    first.release();
    return {dialogs:[],next_cursor:null};
  }));
  async function voiceTurn() {
    const meetingId = randomUUID();
    await db.meeting.create({data:{id:meetingId,userId:owner,title:"Delivery",type:"introduction",
      goals:["Discuss delivery"],hintTypes:["question"]}});
    const {id} = await assistant.createForMeeting(owner,meetingId);
    const start = performance.now();
    let transcriptMs = 0;
    let hintMs = 0;
    const unsubscribe = assistant.subscribe(id,event => {
      if (event.type === "transcript.final" && event.transcript === phrase) transcriptMs = performance.now()-start;
      if (event.type === "response" && event.text === suggestion) hintMs = performance.now()-start;
    });
    try {
      await assistant.submit(owner,id,packet(0));
      await eventually(async()=>Boolean(transcriptMs && hintMs));
      return [Math.round(transcriptMs),Math.round(hintMs)];
    } finally { unsubscribe(); }
  }
  await voiceTurn(); // Warm the database pool and worker.
  const baseline = [];
  for (let i=0;i<5;i++) baseline.push(await voiceTurn());
  const batch = Promise.all(Array.from({length:100},()=>telegram.accountDialogsPage(randomUUID(),randomUUID(),"start")));
  const loaded = [];
  try {
    await first.promise;
    for (let i=0;i<5;i++) loaded.push(await voiceTurn());
    assert.ok(dispatched < 100, "voice results should arrive before the Telegram backlog drains");
  } finally { await batch; }
  assert.equal(dispatched,100);
  t.diagnostic(JSON.stringify({columns:["transcript_ms","hint_ms"],baseline,loaded}));
});

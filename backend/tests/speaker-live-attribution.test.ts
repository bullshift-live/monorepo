import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { refineShortScribeSpeakers } from "../src/assistant/live-speakers";
import { setImmediate } from "node:timers/promises";
import { PGlite } from "@electric-sql/pglite";
import { AssistantService } from "../src/assistant/assistant.service";
import { recognizeMeetingSpeakers, transcribePacket, transcribeScribePacket } from "../src/assistant/live-speakers";
import { SpeakerAttributionService } from "../src/assistant/speaker-calibration";
import type { SpeakerEmbeddingService } from "../src/assistant/speaker-embedding.service";
import type { AppConfigService } from "../src/config/app-config.service";
import type { DatabaseService } from "../src/database/database.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";
import type { WhisperService } from "../src/transcription/whisper.service";

test("digital silence between two speakers preserves their names, timing and enrollment indices", async () => {
  // 16,001 samples per turn: reported millisecond boundaries round into the preceding segment.
  const pcm = Buffer.concat([Buffer.alloc(32002, 1), Buffer.alloc(32002), Buffer.alloc(32002, 2)]);
  const turns = Promise.resolve([
    { start_ms: 0, end_ms: 1000, speaker: "user" as const, embedding: [1, 0] },
    { start_ms: 1000, end_ms: 2000, speaker: "unknown" as const },
    { start_ms: 2000, end_ms: 3000, speaker: "other" as const, person_name: "Анна", embedding: [0, 1] },
  ]);
  const calls: number[] = [];
  const result = await transcribePacket(pcm.toString("base64"), 16000, turns, async wav => {
    calls.push(wav.length - 44);
    return ["", "Начинаем.", "Согласна."][wav[44 + 32]];
  }, new AbortController().signal);
  assert.deepEqual(calls, [32000, 32006]);
  assert.deepEqual(result.segments.map(s => [s.start_ms, s.end_ms, s.person_name ?? s.speaker, s.transcript]),
    [[0, 1000, "user", "Начинаем."], [2000, 3000, "Анна", "Согласна."]]);
  assert.deepEqual(result.vectors.map(v => [v.index, v.embedding]), [[0, [1, 0]], [1, [0, 1]]]);
});

test("a failed segment retries the whole packet without retaining a partial or misattributed turn", async () => {
  const pcm = Buffer.alloc(64_000);
  const windows = Promise.resolve([
    { start_ms: 0, end_ms: 1000, speaker: "user" as const, embedding: [1, 0] },
    { start_ms: 1000, end_ms: 2000, speaker: "other" as const, person_id: "guest", embedding: [0, 1] },
  ]);
  const lengths: number[] = [];
  const result = await transcribePacket(pcm.toString("base64"), 16000, windows, async wav => {
    lengths.push(wav.length - 44);
    if (lengths.length === 2) throw new Error("segment unavailable");
    return lengths.length === 1 ? "Первая фраза" : "Вся запись";
  }, new AbortController().signal);
  assert.deepEqual(lengths, [32_000, 32_000, 64_000]);
  assert.deepEqual(result.segments, [{ start_ms: 0, end_ms: 2000, speaker: "unknown", transcript: "Вся запись" }]);
  assert.deepEqual(result.vectors, []);
});

test("keeps a phrase recognized only with both partial turns in context", async () => {
  const turns = Promise.resolve([{start_ms:0,end_ms:1000,speaker:"user" as const},
    {start_ms:1000,end_ms:2000,speaker:"other" as const}]);
  const lengths:number[] = [];
  const result = await transcribePacket(Buffer.alloc(64000, 1).toString("base64"), 16000, turns, async wav => {
    lengths.push(wav.length - 44);
    return wav.length === 64044 ? "Tomorrow at eleven." : "";
  }, new AbortController().signal);
  assert.deepEqual(lengths, [32000,32000,64000]);
  assert.equal(result.transcript, "Tomorrow at eleven.");
  assert.equal(result.speaker, "unknown");
});

test("the next meeting recognizes the enrolled owner when transcription finishes first", { timeout: 30_000 }, async () => {
  const db = new PGlite();
  const user = randomUUID();
  const meeting = randomUUID();
  let assistant: AssistantService | undefined;
  try {
    for (const migration of ["20261124000000_initial", "20261124010000_mcp_storage", "20261125000000_meeting_materials", "20261125006000_speaker_calibration",
      "20261125007000_meeting_participants", "20261125120000_add_speaker_profiles", "20261125220000_owner_speaker_profile",
      "20261125233000_meeting_preparation", "20261126020100_calendar_briefing_scope", "20261126030000_automatic_preparation", "20261126050600_assistant_lease"]) {
      await db.exec(await readFile(`prisma/migrations/${migration}/migration.sql`, "utf8"));
    }
    await db.query("INSERT INTO app_users(id,name) VALUES($1,'Owner')", [user]);
    await db.query("INSERT INTO meetings(id,user_id,title,type,goals,hint_types) VALUES($1,$2,'Demo','introduction',jsonb_build_array('intro'),'[]')", [meeting, user]);
    const attribution = new SpeakerAttributionService({
      modelId: "test-encoder",
      async extract(_pcm: Buffer, _rate: number, signal: AbortSignal) {
        await setImmediate(undefined, { signal });
        return Float32Array.of(1, 0);
      },
    } as SpeakerEmbeddingService);
    assistant = new AssistantService(db as unknown as DatabaseService,
      { transcribe: async () => "Добрый день." } as unknown as WhisperService,
      { isConfigured: () => true } as OpenRouterService,
      { audioBackend: "whisper", assistantWorkerConcurrency: 4, assistantRequestLeaseMs: 15_000 } as AppConfigService, undefined, undefined, attribution);
    const enrollment = await assistant.createForMeeting(user, meeting);
    const pcm = Buffer.alloc(32000);
    for (let i = 0; i < pcm.length / 2; i++) {
      pcm.writeInt16LE(Math.round(2000 * Math.sin(i * 0.1)), i * 2);
    }
    const packet = { audio: pcm.toString("base64"), sample_rate: 16000 };
    await assistant.calibrateSpeaker(user, enrollment.id, { request_id: "cal", ...packet }, true);
    const nextMeeting = randomUUID();
    await db.query("INSERT INTO meetings(id,user_id,title,type,goals,hint_types) VALUES($1,$2,'Next','introduction',jsonb_build_array('intro'),'[]')", [nextMeeting, user]);
    const session = await assistant.createForMeeting(user, nextMeeting);
    const finished = new Promise<void>((resolve) => {
      assistant!.subscribe(session.id, (event) => {
        if (event.type === "response" || event.type === "request.error") resolve();
      });
    });
    await assistant.submit(user, session.id, { request_id: "turn", ...packet });
    await finished;
    const events = await assistant.events(user, session.id);
    for (const type of ["transcript.final", "response"]) {
      const event = events.find((event) => event.type === type);
      assert.equal(event?.transcript, "Добрый день.");
      assert.equal(event?.speaker, "user", type);
    }
  } finally {
    await assistant?.onModuleDestroy();
    await db.close();
  }
});

test("only a confirmed wearer establishes the interlocutor in a diarized packet", async () => {
  const pcm = Buffer.alloc(64000);
  pcm.writeInt16LE(500, 0);
  for (const matched of [true,false]) {
    const result = await transcribeScribePacket(pcm.toString("base64"), 16000, new AbortController().signal,
      async (_wav,_signal,words) => {
        words([{word:"Да.",start:0,end:.4,speaker:1},{word:"Хорошо.",start:.6,end:1.8,speaker:0}]);
        return "Да. Хорошо.";
      }, async (turns=[]) => turns.map((turn,i)=>({...turn,speaker: i === 1 && matched ? "user" : "unknown"})));
    assert.deepEqual(result.segments.map(s=>s.speaker),matched ? ["other","user"] : ["unknown","unknown"]);
    assert.ok(result.segments.every(s=>!s.person_id && !s.guest_tag));
  }
});

test("opt-in calibration keeps the reference with its owner and off the session response", async()=>{
  const db=new PGlite();
  const user=randomUUID(), meeting=randomUUID();
  const prev=process.env.SCRIBE_REFERENCE_MEETING;
  let assistant:AssistantService|undefined;
  try {
    process.env.SCRIBE_REFERENCE_MEETING=meeting;
    for(const migration of ["20261124000000_initial","20261124010000_mcp_storage","20261125000000_meeting_materials","20261125006000_speaker_calibration","20261125007000_meeting_participants","20261125120000_add_speaker_profiles","20261125220000_owner_speaker_profile"]) {
      await db.exec(await readFile(`prisma/migrations/${migration}/migration.sql`,"utf8"));
    }
    await db.query("INSERT INTO app_users(id,name) VALUES($1,'Wearer')",[user]);
    await db.query("INSERT INTO meetings(id,user_id,title,type,goals,hint_types) VALUES($1,$2,'Trial','introduction',jsonb_build_array('Test'),'[]')",[meeting,user]);
    const encoder=new SpeakerAttributionService({modelId:"test",extract:async()=>Float32Array.of(1,0)} as never);
    assistant=new AssistantService(db as unknown as DatabaseService,{} as never,{} as never,{} as never,undefined,undefined,encoder);
    const session=await assistant.createForMeeting(user,meeting),pcm=Buffer.alloc(160000);
    for(let i=0;i<pcm.length;i+=2)pcm.writeInt16LE(i%4?2000:-2000,i);
    const packet={request_id:"trial",audio:pcm.toString("base64"),sample_rate:16000};
    await assistant.calibrateSpeaker(user,session.id,packet,false);
    const check=async()=>(await db.query<{session:boolean;account:boolean}>(`SELECT s.speaker_calibration ? 'reference' AS session,
      (u.speaker_profiles->'test') ? 'reference' AS account FROM assistant_sessions s JOIN app_users u ON u.id=s.user_id WHERE s.id=$1`,[session.id])).rows[0];
    assert.deepEqual(await check(),{session:true,account:null});
    const reopened=await assistant.createForMeeting(user,meeting);
    assert.equal("speaker_calibration" in reopened,false);
    await assistant.calibrateSpeaker(user,session.id,packet,true);
    assert.deepEqual(await check(),{session:true,account:true});
  }finally{
    if(prev===undefined)delete process.env.SCRIBE_REFERENCE_MEETING;else process.env.SCRIBE_REFERENCE_MEETING=prev;
    await assistant?.onModuleDestroy();await db.close();
  }
});

test("an unlabelled word does not suppress valid Scribe speaker ranges", async () => {
  const pcm = Buffer.alloc(64000);
  pcm.writeInt16LE(500);
  const result = await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_signal,words) => {
      words([{word:"Да.",start:0,end:.3,speaker:1},{word:"М-м.",start:.5,end:.7,speaker:null},
        {word:"Продолжим.",start:.9,end:1.7,speaker:2}]);
      return "Да. М-м. Продолжим.";
    },async ranges => {
      assert.deepEqual(ranges?.map(range=>range.packet_speaker),[1,undefined,2]);
      return ranges!.map(range=>range.packet_speaker===2 ? {...range,speaker:"user"} : range);
    });
  assert.equal(result.transcript,"Да. М-м. Продолжим.");
  assert.deepEqual(result.segments.map(segment=>segment.speaker),["other","unknown","user"]);
});

test("Scribe marks within-sentence continuations but keeps implementation flags out of the transcript", async () => {
  const pcm = Buffer.alloc(128000);
  pcm.writeInt16LE(500);
  const result = await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_signal,words) => {
      words([{word:"Ну,",start:.18,end:1.08,speaker:0},{word:"послушай.",start:1.6,end:2.8,speaker:0}]);
      return "Ну, послушай.";
    },async ranges=>{
      assert.deepEqual(ranges?.map(range=>range.continues_previous),[undefined,true]);
      return ranges!.map(range=>({...range,speaker:"user",owner_continuation:true}));
    });
  assert.deepEqual(result.segments.map(segment=>segment.transcript),["Ну,","послушай."]);
  assert.ok(result.segments.every(segment=>!("continues_previous" in segment) && !("owner_continuation" in segment)));
});

test("another meeting contributes independent wearer samples only for the same owner's saved calibration", {timeout:30_000}, async () => {
  const db=new PGlite();
  const user=randomUUID(), somebody=randomUUID(), model="test-reference";
  const profile={model,embedding:[1,0]};
  try {
    for (const migration of ["20261124000000_initial","20261125006000_speaker_calibration","20261125007000_meeting_participants",
      "20261125120000_add_speaker_profiles","20261125220000_owner_speaker_profile"]) {
      await db.exec(await readFile(`prisma/migrations/${migration}/migration.sql`,"utf8"));
    }
    for (const id of [user,somebody]) await db.query(
      "INSERT INTO app_users(id,name,speaker_profiles) VALUES($1,'Wearer',$2::jsonb)",[id,JSON.stringify({[model]:profile})]);
    const createSession=async (owner:string, enrollment: unknown, specimen?: number[])=>{
      const meeting=randomUUID(), session=randomUUID(), request=randomUUID();
      await db.query("INSERT INTO meetings(id,user_id,title,type,goals,hint_types) VALUES($1,$2,'Test','introduction',jsonb_build_array('intro'),'[]')",
        [meeting,owner]);
      await db.query("INSERT INTO assistant_sessions(id,user_id,meeting_id,status,speaker_calibration) VALUES($1,$2,$3,'open',$4::jsonb)",
        [session,owner,meeting,JSON.stringify(enrollment)]);
      if (!specimen) return session;
      await db.query("INSERT INTO assistant_turn_embeddings(session_id,request_id,model,embedding) VALUES($1,$2,$3,$4::jsonb)",
        [session,request,model,JSON.stringify([{index:0,embedding:specimen}])]);
      await db.query("INSERT INTO assistant_events(session_id,payload) VALUES($1,$2::jsonb)",[session,JSON.stringify({
        type:"transcript.final",request_id:request,segments:[{start_ms:0,end_ms:1800,speaker:"user"}],
      })]);
      return session;
    };
    await createSession(user,{...profile,enrolled_at:"2026-11-29T11:00:00Z"},[.8,.6]);
    await createSession(user,{...profile,embedding:[0,1]},[.6,.8]);
    await createSession(somebody,profile,[.7,.7]);
    const target=await createSession(user,null);
    let anchors: readonly number[][] | undefined;
    let effective: unknown;
    const encoder = { modelId:model, async analyzeTurns(...args:Parameters<SpeakerAttributionService["analyzeTurns"]>) {
      anchors=args[10];
      return [];
    }} as SpeakerAttributionService;
    await recognizeMeetingSpeakers(db as unknown as DatabaseService,encoder,target,"",16000,null,new AbortController().signal,
      [],undefined,undefined,{useOwnerAnchors:true,onOwnerProfile:p=>{effective=p;}});
    assert.deepEqual(effective,profile);
    assert.deepEqual(anchors,[[.8,.6]]);
  } finally {
    await db.close();
  }
});

test("batch review projects only anchored speaker IDs onto original words and abstains when a guest is merged", () => {
  const segments = [
    {start_ms:650,end_ms:1000,speaker:"unknown" as const,packet_speaker:12,transcript:"Ага."},
    {start_ms:1750,end_ms:2060,speaker:"unknown" as const,packet_speaker:12,transcript:"Да."},
    {start_ms:2720,end_ms:3050,speaker:"unknown" as const,packet_speaker:12,transcript:"Понимаю."},
  ];
  const words = [
    {word:"Предыдущая фраза",start:.2,end:2.4,speaker:4},
    {word:"Ага",start:4.68,end:4.93,speaker:4},
    {word:"Да",start:5.75,end:6.02,speaker:9},
    {word:"Продолжаю",start:6.72,end:7.04,speaker:4},
  ];
  const anchor={start_ms:100,end_ms:2500,speaker:"user" as const};
  const text=words.map(word=>word.word).join(" ");
  assert.deepEqual(refineShortScribeSpeakers(segments,words,text,4000,3400,anchor),[0]);
  assert.equal(segments[0].speaker,"unknown");
  assert.deepEqual(refineShortScribeSpeakers(segments,words,text,4000,3400,{...anchor,end_ms:500}),[]);
  assert.deepEqual(refineShortScribeSpeakers(segments,words.slice(0,1),words[0].word,4000,3400,anchor),[]);
  const crossing = [words[0],{...words[1],start:3.98},...words.slice(2)];
  assert.deepEqual(refineShortScribeSpeakers(segments,crossing,text,4000,3400,anchor),[]);
  const guest = {...segments[1],speaker:"other" as const,packet_speaker:33,guest_tag:2};
  const merged = words.map(word=>({...word,speaker:4}));
  assert.deepEqual(refineShortScribeSpeakers([segments[0],guest],merged,text,4000,3400,anchor),[]);
});

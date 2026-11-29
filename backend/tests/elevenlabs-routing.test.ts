import "reflect-metadata";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {AssistantService} from "../src/assistant/assistant.service";
import type {SpeakerAttributionService} from "../src/assistant/speaker-calibration";
import {backendRegistry} from "../src/common/metrics";
import {AppConfigService} from "../src/config/app-config.service";
import {DatabaseService} from "../src/database/database.service";
import type {OpenRouterService} from "../src/llm/openrouter.service";
import type {ElevenLabsRealtime} from "../src/transcription/elevenlabs-realtime";
import {TranscriptionUnavailableError} from "../src/transcription/audio.types";
import type {WhisperService} from "../src/transcription/whisper.service";
import {isolateTelegramWorkerDatabase} from "./telegram-worker-database";

const url = isolateTelegramWorkerDatabase();

test("failed live ElevenLabs packets try direct batch before the configured fallback", {skip:!url}, async t=>{
  const db = new DatabaseService({datasourceUrl:url});
  const userId=randomUUID(), meetingId=randomUUID();
  await db.appUser.create({data:{id:userId,name:"Voice test"}});
  await db.meeting.create({data:{id:meetingId,userId,title:"Voice test",type:"introduction",goals:["Talk"],hintTypes:[]}});
  const attempts:string[]=[];
  let batchSucceeded=false, realtimeAttempts=0;
  const transport={
    async transcribe(_session:string,pcm:Buffer) {
      assert.equal(pcm.length,32000);
      attempts.push("realtime");
      realtimeAttempts++;
      if (realtimeAttempts>=3) return {text:realtimeAttempts===3 ? "" : "[background music]",words:[]};
      throw new TranscriptionUnavailableError("Realtime unavailable");
    },
    async transcribeBatch(wav:Buffer) {
      assert.equal(wav.length,32044);
      attempts.push("batch");
      if (batchSucceeded) throw new TranscriptionUnavailableError("Batch unavailable");
      batchSucceeded=true;
      return {text:"Recovered.",words:[{word:"Recovered.",start:.1,end:.8,speaker:0}]};
    },
    clear() {},
  } as unknown as ElevenLabsRealtime;
  const llm={
    isConfigured:()=>true,
    async transcribeAudio(input:{buffer:Buffer},_signal:AbortSignal,onWords:(words:unknown)=>void) {
      assert.equal(input.buffer.length,32044);
      attempts.push("configured");
      onWords([{word:"Fallback.",start:.1,end:.8,speaker:0}]);
      return "Fallback.";
    },
  } as unknown as OpenRouterService;
  const config=Object.assign(new AppConfigService(),{audioBackend:"openrouter",openRouterSttModel:"elevenlabs/scribe-v2",
    liveElevenLabsStt:true,elevenLabsKey:"test-key"});
  const worker=new AssistantService(db,{} as WhisperService,llm,config,undefined,undefined,undefined,undefined,undefined,undefined,transport);
  t.after(async()=>{await worker.onModuleDestroy();await db.$disconnect();});
  const session=await worker.createForMeeting(userId,meetingId);
  const pcm=Buffer.alloc(32000);
  for(let index=0;index<pcm.length;index+=2)pcm.writeInt16LE(Math.round(4000*Math.sin(index*.1)),index);
  for(const request_id of ["one","two","silence","caption"]){
    await worker.submit(userId,session.id,{request_id,sample_rate:16000,audio:pcm.toString("base64")});
    for(let retry=0;retry<120;retry++){
      const result=await db.query<{status:string}>(
        "SELECT status FROM assistant_requests WHERE session_id=$1::uuid AND request_id=$2",[session.id,request_id],
      );
      assert.notEqual(result.rows[0]?.status,"failed",request_id);
      if(result.rows[0]?.status==="completed")break;
      if(retry===119)assert.fail(`Audio request ${request_id} did not complete`);
      await delay(20);
    }
  }
  const spoken=(await worker.events(userId,session.id)).filter(event=>event.type==="transcript.final");
  assert.deepEqual(spoken.map(event=>event.transcript),["Recovered.","Fallback."]);
  assert.deepEqual(attempts,["realtime","batch","realtime","batch","configured","realtime","realtime"]);
});

async function recognitionAttempts(outcome: string, stage: string) {
  const metric = backendRegistry.getSingleMetric("voice_backend_stage_attempts_total");
  const sample = (await metric?.get())?.values.find(row => row.labels.stage === stage && row.labels.outcome === outcome);
  return sample?.value ?? 0;
}

function packet(index:number) {
  const pcm=Buffer.alloc(32000);
  for (let i=0;i<pcm.length;i+=2) pcm.writeInt16LE(Math.round(4000*Math.sin(i*.1)),i);
  pcm.writeInt16LE(1000+index,0);
  return {request_id:"turn"+index,audio:pcm.toString("base64"),sample_rate:16000};
}

async function eventually(check:()=>Promise<boolean>) {
  for (let i=0;i<120;i++) {
    if (await check()) return;
    await delay(20);
  }
  assert.fail("Timed out waiting for the live event");
}

test("optional ElevenLabs recheck keeps primary text and timing and counts success and HTTP failure once", {skip:!url}, async t => {
  const db = new DatabaseService({datasourceUrl:url});
  const owner = randomUUID(), meeting = randomUUID(), modelId = "speaker-recheck-test";
  await db.appUser.create({data:{id:owner,name:"Owner",speakerProfiles:{[modelId]:{model:modelId,embedding:[1,0]}}}});
  await db.meeting.create({data:{id:meeting,userId:owner,title:"Recheck",type:"introduction",goals:["Talk"],hintTypes:[]}});
  let primaryCalls = 0, batchCalls = 0;
  type Prior = NonNullable<ReturnType<Awaited<ReturnType<ElevenLabsRealtime["transcribe"]>>["previousOwnerPacket"]>>;
  let prior: Prior | undefined;
  const realtime = {
    async transcribe() {
      const opening = primaryCalls++ === 0;
      const text = opening ? "Opening voice." : primaryCalls === 2 ? "Yeah!" : "Thanks.";
      return {
        text,words:[{word:text,start:.2,end:opening ? 1.95 : .54,speaker:7}],
        identity: () => undefined, speakerHistory: () => undefined, recentOwner: () => false,
        previousOwnerPacket: () => prior,
        rememberOwnerEvidence(_fingerprint:string, _evidence:unknown, packet?:Prior) {
          if (packet) prior = packet;
        },
        confirm() {},
      };
    },
    async transcribeBatch(wav:Buffer) {
      assert.equal(wav.length,44 + 96_000);
      if (++batchCalls === 2) throw new TranscriptionUnavailableError("Synthetic provider error");
      return {text:"Opening voice. Yeah.",words:[
        {word:"Opening voice.",start:.2,end:1.95,speaker:2},{word:"Yeah.",start:2.21,end:2.52,speaker:2},
      ]};
    },
    close() {}, clear() {},
  };
  const encoder = {
    modelId, async analyzeTurns(...args: Parameters<SpeakerAttributionService["analyzeTurns"]>) {
      return primaryCalls === 1 ? (args[6] ?? []).map(range=>({...range,speaker:"user",embedding:[1,0]})) : args[6] ?? [];
    },
  } as SpeakerAttributionService;
  const config = Object.assign(new AppConfigService(),{liveElevenLabsStt:true,liveElevenLabsSpeakerRecheck:true,elevenLabsKey:"test-key",audioBackend:"openrouter"});
  const worker = new AssistantService(db,{} as WhisperService,{isConfigured:()=>true} as OpenRouterService,config,
    undefined,undefined,encoder,undefined,undefined,undefined,realtime as unknown as ElevenLabsRealtime);
  t.after(async()=>{await worker.onModuleDestroy();await db.$disconnect();});
  const session = await worker.createForMeeting(owner,meeting);
  const stage = "elevenlabs_speaker_recheck";
  const beforeOk = await recognitionAttempts("ok",stage), beforeError = await recognitionAttempts("error",stage);
  const opening = Buffer.from(packet(0).audio,"base64");
  for (const index of [0,1,2]) {
    const input=packet(index);
    if (index === 0) input.audio=Buffer.concat([opening,opening]).toString("base64");
    await worker.submit(owner,session.id,input);
    await eventually(async()=>(await worker.events(owner,session.id)).some(event=>event.type==="transcript.final" && event.request_id===input.request_id));
  }
  const results=(await worker.events(owner,session.id)).filter(event=>event.type==="transcript.final");
  assert.deepEqual(results.map(event=>[event.speaker,event.transcript]),[["user","Opening voice."],["user","Yeah!"],["unknown","Thanks."]]);
  assert.deepEqual(results[1].segments,[{speaker:"user",start_ms:200,end_ms:540,packet_speaker:7,transcript:"Yeah!"}]);
  assert.equal(await recognitionAttempts("ok",stage) - beforeOk,1);
  assert.equal(await recognitionAttempts("error",stage) - beforeError,1);
  assert.equal((await db.query("SELECT request_id FROM assistant_turn_embeddings WHERE session_id=$1::uuid",[session.id])).rowCount,1);
});

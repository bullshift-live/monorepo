import test from "node:test";
import assert from "node:assert/strict";
import {transcribeScribePacket} from "../src/assistant/live-speakers";

const pcm = Buffer.alloc(64000, 32);
pcm.writeInt16LE(-3000);
const reference = Buffer.alloc(128000, 1);
const word = (word:string,start:number,end:number,speaker:number)=>({word,start,end,speaker});
for(const mode of ["valid","crossing","missing","ambiguous","incomplete","absent"]) {
  test("Scribe reference "+mode,async()=>{
    let calls=0;
    const result=await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,async(wav,_signal,emit)=>{
      calls++;
      if(wav.length===pcm.length+44){emit([word("real",0,0.4,1)]);return "real";}
      const words=[word("private",0.1,1,8),word("sample",1.2,3.7,mode==="ambiguous"?9:8),
        word("contact",mode==="crossing"?4.4:4.6,5,3),word("guest",5.1,5.4,4),word("hello",5.5,6,mode==="absent"?4:8)];
      if(mode!=="missing")emit(words);
      return words.map(w=>w.word).join(" ")+(mode==="incomplete"?" omitted":"");
    },async ranges=>(ranges||[]).map(r=>r.packet_speaker===3?{...r,speaker:"other",person_id:"known"}:r),reference);
    if(["missing","crossing","incomplete"].includes(mode)){
      assert.equal(calls,2);assert.equal(result.transcript,"real");return;
    }
    assert.equal(calls,1);assert.equal(result.transcript,"contact guest hello");
    assert.equal(result.segments[0].start_ms,100);assert.equal(result.segments[0].person_id,"known");
    assert.equal(result.segments.some(s=>s.speaker==="user"),mode==="valid");
    assert.equal(result.segments.at(-1)?.person_id,undefined);
  });
}

import { confirmContactMatches } from "../src/assistant/live-speakers";
test("contact assignment needs two matching packets and preserves manual guest names",async()=>{
  for(const [prior,expected] of [[[],false],[[{person:"known",embedding:[0,1]}],false],[[{person:"known",embedding:[1,0]}],true]] as const){
    const segment={start_ms:0,end_ms:1200,speaker:"other" as const,person_id:"known",person_name:"name",transcript:"hello"};
    const vectors:{index:number;embedding:number[];candidate?:string}[]=[{index:0,embedding:[1,0]}];
    await confirmContactMatches({query:async()=>({rows:prior})} as never,"session","request","model",[segment],vectors);
    assert.equal(Boolean(segment.person_id),expected);assert.equal(vectors[0].candidate,"known");
  }
});

import {SpeakerAttributionService} from "../src/assistant/speaker-calibration";
test("the regular calibration chooses a speech-rich reference from the accepted audio",async()=>{
  const service=new SpeakerAttributionService({modelId:"unit",extract:async()=>Float32Array.of(1,0)} as never);
  const audio=Buffer.alloc(16000*2*60);
  for(let offset=0;offset<audio.length;offset+=2) audio.writeInt16LE(offset%4===0?1000:-1000,offset);
  let saved:Buffer|undefined;
  await service.calibrateRecording(audio,16000,undefined,clip=>{saved=clip;});
  assert.equal(saved?.length,16000*2*5);
  saved=undefined;
  await service.calibrateRecording(audio.subarray(0,32000),16000,undefined,clip=>{saved=clip;});
  assert.equal(saved,undefined);
});

test("independent long turns sharing a Scribe guest label are verified separately",async()=>{
  const audio=Buffer.alloc(16000*2*6);audio.writeInt16LE(300);
  const tags:number[]=[];
  const result=await transcribeScribePacket(audio.toString("base64"),16000,new AbortController().signal,async(_w,_s,emit)=>{
    emit([word("sample",0,3,0),word("visitor",4.6,5.8,1),word("owner",6,7.4,0),word("contact",8,9.8,1)]);
    return "sample visitor owner contact";
  },async(ranges=[] )=>ranges.map((r,i)=>{
    tags.push(r.packet_speaker!);
    return i===2?{...r,person_id:"contact",speaker:"other"}:r;
  }),reference);
  assert.notEqual(tags[0],tags[2]);
  assert.deepEqual(result.segments.map(s=>s.person_id),[undefined,undefined,"contact"]);
  assert.deepEqual(result.segments.map(s=>s.packet_speaker),[1,0,1]);
});

test("a verified acoustic owner survives a changed Scribe number when the reference voice is absent from live words", async () => {
  const result = await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_signal,emit) => {
      emit([word("sample",0.1,3,0),word("live",4.6,5.8,1)]);
      return "sample live";
    }, async (ranges=[]) => ranges.map(r=>({...r,speaker:"user"})), reference);
  assert.equal(result.speaker,"user");
});

test("a recent wearer sample must match enrollment independently before it can identify another phrase", async () => {
  const {SpeakerMatcher} = await import("../src/assistant/speaker-segments");
  const at = (angle:number) => [Math.cos(angle), Math.sin(angle)];
  const owner = at(0), live = at(1.03);
  const wearer = new SpeakerMatcher(owner, [], [], at(0.75));
  assert.equal(wearer.match(live).speaker, "user");
  assert.equal(wearer.match(live, "wearer_range").wearer_reference, undefined);
  assert.equal(wearer.match(owner, "wearer_range").wearer_reference, true);
  const competing = new SpeakerMatcher(owner, [{id:"person",name:"Participant",embedding:owner}], []);
  assert.equal(competing.match(owner, "wearer_range").wearer_reference, undefined);
  assert.notEqual(new SpeakerMatcher(owner,[],[],at(1.03)).match(live).speaker,"user");
  assert.notEqual(new SpeakerMatcher(owner,[],[],at(0.75)).match(at(1.5)).speaker,"user");
});

test("recent conversation identifies the other speaker without replaying old words", async () => {
  let calls=0;
  const result=await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_signal,emit)=>{
      calls++;
      emit([word("enrolled",0.1,3,8),word("earlier",4.8,5.9,8),word("current",7.1,8.3,1)]);
      return "enrolled earlier current";
    },async(ranges=[])=>ranges,reference,[pcm]);
  assert.equal(calls,1);
  assert.equal(result.transcript,"current");
  assert.equal(result.speaker,"other");
  assert.equal(result.segments[0].start_ms,100);
});

test("a separately diarized sound caption does not create a guest", async () => {
  const result = await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_signal,emit) => {
      emit([word("Пока",0.1,0.4,1),word("[звук отключения]",0.6,1.5,2)]);
      return "Пока [звук отключения]";
    }, async (ranges=[])=>ranges.map(r=>({...r,speaker:"other",guest_tag:1})));
  assert.equal(result.transcript,"Пока");
  assert.equal(result.segments.length,1);
});

test("a short unresolved phrase requires two corroborations within its original time range", async () => {
  const { confirmsShortOwner } = await import("../src/assistant/live-speakers");
  const previous={start_ms:300,end_ms:600,speaker:"unknown" as const,transcript:"Алло!"};
  const heard=[{word:"Алло",speaker:2,start:.31,end:.59}];
  assert.equal(confirmsShortOwner(previous,heard,2),true);
  assert.equal(confirmsShortOwner(previous,heard,1),false);
  assert.equal(confirmsShortOwner(previous,[{...heard[0],word:"Пока"}],2),false);
  assert.equal(confirmsShortOwner(previous,[{...heard[0],start:.8,end:1}],2),false);
  assert.equal(confirmsShortOwner({...previous,guest_tag:1},heard,2),false);
});

test("late owner confirmation persists both event views once, preserving human review", async () => {
  const {PGlite} = await import("@electric-sql/pglite");
  const {AssistantService} = await import("../src/assistant/assistant.service");
  const db = new PGlite();
  const session="00000000-0000-4000-8000-000000000001";
  const service=new AssistantService(db as never,{} as never,{} as never,{} as never);
  try {
    await db.exec("CREATE TABLE assistant_events(id bigserial PRIMARY KEY,session_id uuid,payload jsonb)");
    for (const request of ["pending","reviewed"]) {
      for (const type of ["transcript.final","response"]) {
        const segment={speaker:"unknown",transcript:"hello",...(request==="reviewed" && {speaker_reviewed:true})};
        await db.query("INSERT INTO assistant_events(session_id,payload) VALUES ($1,$2::jsonb)",[session,JSON.stringify({
          type,request_id:request,speaker:"unknown",segments:[segment]})]);
      }
    }
    const apply=(request:string)=>db.transaction(tx=>service["resolveShortOwner"](tx as never,session,request));
    assert.equal((await apply("pending"))?.type,"speaker.resolved");
    assert.equal(await apply("pending"),undefined);
    assert.equal(await apply("reviewed"),undefined);
    const data=await db.query<{name:string}>("SELECT payload#>>'{segments,0,speaker}' AS name FROM assistant_events WHERE payload ? 'segments' ORDER BY id");
    assert.deepEqual(data.rows.map(row=>row.name),["user","user","unknown","unknown"]);
  } finally { await db.close(); }
});

test("an independent guest sample links reordered speakers without leaking its words",async()=>{
  const result=await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_sig,emit)=>{
      emit([word("enrolled",0.1,3,8),word("visitor",4.6,5.3,4),word("hello",7.05,7.5,8),word("hi",7.6,8.3,4)]);
      return "enrolled visitor hello hi";
    },async (ranges=[])=>ranges,reference,[],undefined,[{tag:9,pcm}]);
  assert.equal(result.transcript,"hello hi");
  assert.deepEqual(result.segments.map(s=>s.guest_confirmed),[undefined,true]);
  assert.deepEqual(result.segments.map(s=>[s.speaker,s.guest_tag]),[["user",undefined],["other",9]]);
});

test("different guests retain separate samples; a provider collision cannot map two guests to one",async()=>{
  for (const collision of [false,true]) {
    const result=await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
      async (_wav,_signal,emit)=>{
        const words=[word("owner",0.1,3,6),word("first",4.6,6,2),word("second",7.1,8,collision?2:4),
          word("here",9.55,9.9,6),word("one",10,10.4,2),word("two",10.5,11,4)];
        emit(words);return words.map(w=>w.word).join(" ");
      },async(ranges=[])=>ranges,reference,[],undefined,[{tag:11,pcm},{tag:12,pcm}]);
    assert.deepEqual(result.segments.map(s=>s.guest_tag),collision?[undefined,undefined,undefined]:[undefined,11,12]);
    assert.equal(result.transcript,"here one two");
  }
});

test("unidentified speakers are pooled only within their own diarized range until matched again",async()=>{
  const {collectGuestReferences}=await import("../src/assistant/guest-references");
  const voiced=Buffer.alloc(64000);
  for(let i=0;i<voiced.length;i+=2) voiced.writeInt16LE(i%4?1200:-1200,i);
  const turn=(label:number,a:number,b:number)=>({packet_speaker:label,start_ms:a,end_ms:b,speaker:"other" as const});
  const samples=collectGuestReferences(voiced,16000,[turn(1,0,600),turn(2,650,1250)],new Map(),[]);
  assert.equal(samples.length,2);
  const next=collectGuestReferences(voiced,16000,[{...turn(8,0,600),guest_tag:15}],new Map([[8,samples[0]]]),samples);
  assert.equal(next.filter(r=>r.tag===15).length,1);
  assert.equal(next.find(r=>r.tag===undefined),samples[1]);
  assert.deepEqual(collectGuestReferences(Buffer.alloc(64000),16000,[turn(1,0,600)],new Map(),[]),[]);
  assert.deepEqual(collectGuestReferences(voiced,16000,[turn(1,0,900),turn(2,100,700)],new Map(),[]),[]);
});

test("a returning guest keeps the reference number when the wearer is silent",async()=>{
  const result=await transcribeScribePacket(pcm.toString("base64"),16000,new AbortController().signal,
    async (_wav,_signal,emit)=>{
      const words=[word("owner",.1,3,8),word("visitor",4.6,5.3,4),word("reply",7.05,7.8,4)];
      emit(words);
      return "owner visitor reply";
    },async (ranges=[])=>ranges,reference,[],undefined,[{tag:9,pcm}]);
  assert.deepEqual(result.segments.map(s=>[s.speaker,s.guest_tag,s.transcript]),[["other",9,"reply"]]);
});

test("short context confirms only unresolved turns with matching words and time", async () => {
  const { shortSpeakerCorrections } = await import("../src/assistant/short-speaker-recheck");
  const segment = { speaker:"unknown" as const, start_ms:300, end_ms:850, transcript:"Да ничего" };
  const retry = { ...segment, speaker:"user" as const, transcript:"Да ничего." };
  assert.deepEqual(shortSpeakerCorrections([segment], [retry]), [{index:0,identity:{speaker:"user"}}]);
  const confirmedGuest = { ...segment, speaker:"other" as const, guest_tag:3, guest_confirmed:true as const };
  assert.deepEqual(shortSpeakerCorrections([segment], [confirmedGuest]), [{index:0,identity:{speaker:"other",guest_tag:3,guest_confirmed:true}}]);
  assert.deepEqual(shortSpeakerCorrections([{...segment,speaker:"other"},segment],
    [{...retry, transcript:"Другое"}, {...retry,start_ms:900,end_ms:1200}]), []);
  assert.deepEqual(shortSpeakerCorrections([segment],[retry,confirmedGuest]),[]);
  assert.deepEqual(shortSpeakerCorrections([{...segment,speaker_reviewed:true}],[retry]),[]);
});

test("the asynchronous Scribe recheck publishes only the corrected segment and keeps the original transcript", async () => {
  const { PGlite } = await import("@electric-sql/pglite");
  const { AssistantService } = await import("../src/assistant/assistant.service");
  const db = new PGlite();
  const session = "00000000-0000-4000-8000-000000000001";
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  const service = new AssistantService(db as never, {} as never, {
    async transcribeAudio(_input: unknown, _signal: AbortSignal, words: (value: unknown) => void) {
      await waiting;
      words([word("sample", .1, 3.9, 1), word("guest", 4.6, 5.3, 2),
        word("wearer", 6.1, 6.8, 1), word("Да", 7.8, 8, 2), word("Ответ", 8.4, 8.8, 1)]);
      return "sample guest wearer Да Ответ";
    },
  } as never, {} as never);
  try {
    await db.exec("CREATE TABLE assistant_sessions(id uuid, status text); CREATE TABLE assistant_events(id bigserial PRIMARY KEY, session_id uuid, payload jsonb)");
    await db.query("INSERT INTO assistant_sessions VALUES($1,'open')",[session]);
    const segments = [
      { speaker:"unknown" as const, transcript:"Да.", start_ms:300, end_ms:500 },
      { speaker:"user" as const, transcript:"Ответ", start_ms:900, end_ms:1300 },
    ];
    const original = { request_id:"target", speaker:"unknown", transcript:"Да. Ответ", segments };
    for (const type of ["transcript.final","response"]) {
      await db.query("INSERT INTO assistant_events(session_id,payload) VALUES ($1,$2::jsonb)",[session,JSON.stringify({...original,type})]);
    }
    service["scheduleSpeakerRecheck"]({ session_id:session, request_id:"target", meeting_language:"ru" } as never,
      pcm.toString("base64"),16000,segments,reference,{ history:[Buffer.alloc(32000)], guests:[{tag:9,pcm:Buffer.alloc(32000)}] });
    assert.equal((await db.query("SELECT id FROM assistant_events")).rows.length,2);
    finish();
    await service["speakerRecheck"];
    const {rows} = await db.query<{payload:Record<string, unknown>}>("SELECT payload FROM assistant_events ORDER BY id");
    assert.deepEqual(rows.map(({payload})=>payload.type),["transcript.final","response","speaker.resolved"]);
    assert.deepEqual(rows[0].payload.segments,[{...segments[0],speaker:"other",guest_tag:9,guest_confirmed:true},segments[1]]);
    assert.deepEqual(rows[1].payload.segments,rows[0].payload.segments);
    assert.equal(rows[0].payload.transcript,original.transcript);
    assert.equal(rows[2].payload.segment_index,0);
  } finally { finish(); await service["speakerRecheck"]; await db.close(); }
});

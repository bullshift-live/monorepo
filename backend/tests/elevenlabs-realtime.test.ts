import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { test } from "node:test";
import WebSocket, { type ClientOptions } from "ws";
import { TranscriptionUnavailableError } from "../src/transcription/audio.types";
import { ElevenLabsRealtime } from "../src/transcription/elevenlabs-realtime";

type Chunk = { message_type: string; audio_base_64: string; commit: boolean; sample_rate: number };

class FakeSocket extends EventEmitter {
  readyState: number = WebSocket.CONNECTING;
  chunks: Chunk[] = [];

  start() {
    this.readyState = WebSocket.OPEN;
    this.emit("open");
    this.message({message_type:"session_started"});
  }

  message(body: Record<string, unknown>) { this.emit("message", Buffer.from(JSON.stringify(body))); }
  send(data: string, done?: (error?: Error) => void) {
    this.chunks.push(JSON.parse(data));
    done?.();
  }
  terminate() {
    this.readyState = WebSocket.CLOSED;
    this.emit("close");
  }
}

function setup() {
  const connections: {socket: FakeSocket; url: URL; options: ClientOptions}[] = [];
  const transport = new ElevenLabsRealtime("secret-test", (url, options) => {
    const socket = new FakeSocket();
    connections.push({socket,url,options});
    return socket as unknown as WebSocket;
  });
  return {transport, connections};
}

const pcm = Buffer.alloc(32_000, 7);
const owner = new Map([[0,{speaker:"user" as const}]]);

test("ElevenLabs batch sends the original WAV and returns packet-local speaker numbers", async () => {
  const wav = Buffer.from("RIFF-test-waveform");
  const transport = new ElevenLabsRealtime("secret-test", undefined, async (input, init) => {
    assert.equal(String(input),"https://api.elevenlabs.io/v1/speech-to-text");
    assert.equal(init?.method,"POST");
    assert.equal(init?.redirect,"error");
    assert.equal(new Headers(init?.headers).get("xi-api-key"),"secret-test");
    const form = init?.body;
    assert.ok(form instanceof FormData);
    assert.equal(form.get("model_id"),"scribe_v3");
    assert.equal(form.get("diarize"),"true");
    assert.equal(form.get("language_code"),"ru");
    assert.equal(form.get("num_speakers"),null);
    const file = form.get("file");
    assert.ok(file instanceof Blob);
    assert.equal(file.type,"audio/wav");
    assert.deepEqual(Buffer.from(await file.arrayBuffer()),wav);
    return Response.json({text:"Привет.",words:[
      {text:"При",type:"word",start:0,end:.2,speaker_id:"speaker_2"},
      {text:"вет.",type:"word",start:.2,end:.4,speaker_id:null},
    ]});
  });
  assert.deepEqual(await transport.transcribeBatch(wav,"ru",new AbortController().signal),{
    text:"Привет.",
    words:[{word:"При",type:"word",start:0,end:.2,speaker:2},{word:"вет.",type:"word",start:.2,end:.4}],
  });
});

test("ElevenLabs batch separates provider failure from successful empty transcription", async () => {
  const signal = new AbortController().signal;
  const wav = Buffer.from("RIFF-test-waveform");
  const unauthorized = new ElevenLabsRealtime("secret-test",undefined,async () => Response.json({detail:"private"}, {status:401}));
  await assert.rejects(unauthorized.transcribeBatch(wav,undefined,signal), error =>
    error instanceof TranscriptionUnavailableError && !error.retryable && !error.message.includes("private"));
  const offline = new ElevenLabsRealtime("secret-test",undefined,async () => {throw new TypeError("private");});
  await assert.rejects(offline.transcribeBatch(wav,undefined,signal), error =>
    error instanceof TranscriptionUnavailableError && error.retryable && !error.message.includes("private"));
  const silence = new ElevenLabsRealtime("secret-test",undefined,async () => Response.json({text:"",words:[]}));
  assert.deepEqual(await silence.transcribeBatch(wav,undefined,signal),{text:"",words:[]});
});

test("ElevenLabs batch aborts an in-flight request with the caller's reason", async () => {
  const controller = new AbortController();
  let downstream: AbortSignal | null | undefined;
  const transport = new ElevenLabsRealtime("secret-test",undefined,async (_input, init) => {
    downstream = init?.signal;
    return new Promise(() => {});
  });
  const pending = transport.transcribeBatch(Buffer.from("RIFF-test-waveform"),undefined,controller.signal);
  const reason = new DOMException("Stopped", "AbortError");
  controller.abort(reason);
  await assert.rejects(pending, error => error === reason);
  assert.equal(downstream?.reason,reason);
});

function answer(socket: FakeSocket, index: number, start: number, labels: (number | null)[] = [0]) {
  socket.message({message_type:"committed_transcript",segment_index:index,text:"One. Two!"});
  socket.message({message_type:"diarized_transcript",segment_index:index,text:"One. Two!",words:labels.map((label,i)=>({
    type:"word",text:i ? "Two!" : "One.",start:start+i*.4,end:start+i*.4+.125,speaker_id:label===null?null:`speaker_${label}`,
  }))});
}

test("ElevenLabs sends only new PCM on one session and offsets words back to each packet", async t => {
  const {transport, connections} = setup();
  t.after(()=>transport.clear());
  const signal=new AbortController().signal;
  const first=transport.transcribe("room",pcm,16_000,"ru",signal);
  const [{socket,url,options}]=connections;
  assert.equal(url.hostname,"api.elevenlabs.io");
  assert.equal(url.searchParams.get("model_id"),"scribe_v3_live");
  assert.equal(url.searchParams.get("diarize"),"true");
  assert.equal(url.searchParams.get("commit_strategy"),"manual");
  assert.equal(url.searchParams.get("language_code"),"ru");
  assert.equal(url.searchParams.get("audio_format"),"pcm_16000");
  assert.equal(options.headers?.["xi-api-key"],"secret-test");
  assert.deepEqual(socket.chunks,[]);
  socket.start();
  answer(socket,0,.125,[0,null]);
  assert.equal((await first).text,"One. Two!");
  const second=transport.transcribe("room",pcm.subarray(0,16_000),16_000,"ru",signal);
  assert.equal(connections.length,1);
  assert.deepEqual(socket.chunks.map(chunk=>[Buffer.from(chunk.audio_base_64,"base64").length,chunk.commit]),
    [[16_000,false],[16_000,true],[16_000,true]]);
  assert.deepEqual(Buffer.concat(socket.chunks.map(chunk=>Buffer.from(chunk.audio_base_64,"base64"))),
    Buffer.concat([pcm,pcm.subarray(0,16_000)]));
  answer(socket,1,1.125);
  const words=(await second).words as {word:string;start:number;end:number;speaker?:number}[];
  assert.deepEqual(words.map(w=>[w.word,w.start,w.end,w.speaker]),[["One.",.125,.25,0]]);
  assert.deepEqual(((await first).words as {speaker?:number}[]).map(w=>w.speaker),[0,undefined]);
});

test("ElevenLabs requires independent confirmations and discards conflicting merged identities", async t => {
  const {transport, connections} = setup();
  t.after(()=>transport.clear());
  const signal=new AbortController().signal;
  async function next(index:number, labels=[0]) {
    const pending=transport.transcribe("room",pcm,16_000,undefined,signal);
    const socket=connections[0].socket;
    if (!index) socket.start();
    answer(socket,index,index+.125,labels);
    return pending;
  }
  let result=await next(0);
  result.confirm(owner,"first");
  result.confirm(owner,"different-during-same-commit");
  assert.equal(result.identity(0),undefined);
  result=await next(1);
  result.confirm(owner,"first");
  assert.equal(result.identity(0),undefined);
  result=await next(2);
  result.confirm(owner,"second");
  assert.deepEqual(result.identity(0),{speaker:"user"});
  const socket=connections[0].socket;
  socket.message({message_type:"speakers_merged",from_speaker_id:"speaker_2",to_speaker_id:"speaker_0"});
  assert.equal(result.identity(0),undefined);
  result=await next(3,[1]);
  assert.deepEqual(result.identity(0),{speaker:"user"});
  result.confirm(new Map([[1,{speaker:"other",guest_tag:5}]]),"third");
  socket.message({message_type:"speakers_merged",from_speaker_id:"speaker_1",to_speaker_id:"speaker_0"});
  assert.equal(result.identity(0),undefined);
  result=await next(4,[1]);
  assert.equal((result.words as {speaker:number}[])[0].speaker,0);
  assert.equal(result.identity(0),undefined);

  result=await next(5,[3]);
  result.confirm([[3,{speaker:"other",guest_tag:5}]],"fourth");
  result=await next(6,[3]);
  result.confirm([[3,{speaker:"other",guest_tag:5}]],"fifth");
  assert.deepEqual(result.identity(3),{speaker:"other",guest_tag:5});
  result=await next(7,[3]);
  result.confirm([[3,{speaker:"user"}],[3,{speaker:"other",guest_tag:5}]],"mixed");
  assert.equal(result.identity(3),undefined);
});

test("ElevenLabs cancels a stalled request and isolates confirmations from old connections", async t => {
  const {transport, connections}=setup();
  t.after(()=>transport.clear());
  const signal=new AbortController().signal;
  const pending=transport.transcribe("room",pcm,16_000,undefined,signal);
  connections[0].socket.start();
  answer(connections[0].socket,0,.125);
  const old=await pending;
  old.confirm(owner,"first");
  const abort=new AbortController();
  const stalled=transport.transcribe("room",pcm,16_000,undefined,abort.signal);
  abort.abort(new DOMException("Deadline","TimeoutError"));
  await assert.rejects(stalled,e=>e instanceof TranscriptionUnavailableError && e.cause instanceof Error && e.cause.name==="TimeoutError");
  assert.equal(connections[0].socket.readyState,WebSocket.CLOSED);
  const reopened=transport.transcribe("room",pcm,16_000,undefined,signal);
  connections[1].socket.start();
  answer(connections[1].socket,0,.125);
  const clean=await reopened;
  clean.confirm(owner,"second");
  assert.equal(clean.identity(0),undefined);
  assert.equal(old.identity(0),undefined);
});

test("owner continuity requires two distinct committed packets and stops at voice contradictions or merges", async t => {
  const {transport,connections}=setup();
  t.after(()=>transport.clear());
  const signal=new AbortController().signal;
  async function next(index:number) {
    const pending=transport.transcribe("room",pcm,16_000,undefined,signal);
    const {socket}=connections[0];
    if (!index) socket.start();
    answer(socket,index,index+.125,[0,1]);
    return pending;
  }
  const ownerLabels={profileKey:"calibration-a",labels:new Map([[0,"owner" as const]])};
  const first=await next(0);
  first.rememberOwnerEvidence("sample-one",ownerLabels);
  assert.equal((await next(1)).recentOwner(0,"calibration-a"),false);

  const second=await next(2);
  second.rememberOwnerEvidence("sample-one",ownerLabels);
  const third=await next(3);
  assert.equal(third.recentOwner(0,"calibration-a"),false);
  third.rememberOwnerEvidence("sample-two",ownerLabels);

  const fourth=await next(4);
  assert.equal(fourth.recentOwner(0,"calibration-a"),true);
  assert.equal(fourth.recentOwner(0,"calibration-b"),false);
  assert.equal(fourth.recentOwner(0,"calibration-a","sample-one"),false);
  assert.equal(fourth.recentOwner(1,"calibration-a"),false);
  fourth.rememberOwnerEvidence("conflict",{profileKey:"calibration-a",labels:new Map([[0,"conflict"]])});
  const fifth=await next(5);
  assert.equal(fifth.recentOwner(0,"calibration-a"),false);
  connections[0].socket.message({message_type:"speakers_merged",from_speaker_id:"speaker_0",to_speaker_id:"speaker_1"});
  const sixth=await next(6);
  assert.equal(sixth.recentOwner(1,"calibration-a"),false);
});

test("speaker recheck retains only a recent confirmed owner packet in its original connection", async t => {
  const {transport,connections}=setup();
  t.after(()=>transport.clear());
  const now=Date.now();
  let time=now;
  t.mock.method(Date,"now",()=>time);
  const signal=new AbortController().signal;
  const anchor={speaker:"user" as const,start_ms:100,end_ms:1900};
  const labels={profileKey:"calibration-a",labels:new Map([[0,"owner" as const]])};
  const conflict={profileKey:"calibration-a",labels:new Map([[0,"conflict" as const]])};
  const ownerPcm=Buffer.alloc(64_000,9);
  const savedPcm=Buffer.from(ownerPcm);
  let offset=0, index=0;
  async function next(samples: Buffer, room="room") {
    const previous=connections.length;
    const pending=transport.transcribe(room,samples,16_000,undefined,signal);
    if (connections.length!==previous) {
      connections.at(-1)!.socket.start();
      offset=0;
      index=0;
    }
    answer(connections.at(-1)!.socket,index++,offset+.125,[0]);
    offset+=samples.length/32_000;
    return pending;
  }

  const first=await next(ownerPcm);
  first.rememberOwnerEvidence("sample",labels,{pcm:ownerPcm,anchor});
  ownerPcm.fill(17);
  const second=await next(pcm);
  const prior=second.previousOwnerPacket("calibration-a","current");
  assert.deepEqual(prior,{pcm:savedPcm,anchor});
  assert.equal(second.previousOwnerPacket("calibration-a","current"),prior);
  assert.equal(second.previousOwnerPacket("calibration-b","current"),undefined);
  assert.equal(second.previousOwnerPacket("calibration-a","sample"),undefined);
  // Repeated evidence cannot replace the original source or postpone its deadline.
  time=now+14_000;
  second.rememberOwnerEvidence("sample",labels,{pcm,anchor:{...anchor,end_ms:900}});
  time=now+15_050;
  assert.equal(second.previousOwnerPacket("calibration-a","current"),undefined);

  const conflictStart=await next(savedPcm);
  conflictStart.rememberOwnerEvidence("after-expiry",labels,{pcm:savedPcm,anchor});
  const contradicted=await next(pcm);
  contradicted.rememberOwnerEvidence("contradiction",conflict);
  assert.equal(contradicted.previousOwnerPacket("calibration-a","current"),undefined);

  const mergeStart=await next(savedPcm);
  mergeStart.rememberOwnerEvidence("pre-merge",labels,{pcm:savedPcm,anchor});
  assert.ok(mergeStart.previousOwnerPacket("calibration-a","current"));
  connections[0].socket.message({message_type:"speakers_merged",from_speaker_id:"speaker_0",to_speaker_id:"speaker_1"});
  assert.equal(mergeStart.previousOwnerPacket("calibration-a","current"),undefined);
  assert.equal((await next(pcm)).previousOwnerPacket("calibration-a","current"),undefined);

  transport.close("room");
  const newConnection=await next(savedPcm);
  assert.equal(newConnection.previousOwnerPacket("calibration-a","current"),undefined);
  const otherRoom=await next(savedPcm,"other-room");
  assert.equal(otherRoom.previousOwnerPacket("calibration-a","current"),undefined);
});

test("speaker recheck declines invalid, oversized, and unconfirmed packet audio", async t => {
  const {transport,connections}=setup();
  t.after(()=>transport.clear());
  const signal=new AbortController().signal;
  const labels={profileKey:"calibration-a",labels:new Map([[0,"owner" as const]])};
  const anchor={speaker:"user" as const,start_ms:100,end_ms:1900};
  for (const {size,validAudio,validLabel} of [
    {size:64_000,validAudio:false,validLabel:true},
    {size:9*32_000,validAudio:true,validLabel:true},
    {size:64_000,validAudio:true,validLabel:false},
  ]) {
    const room=String(size)+String(validAudio)+String(validLabel);
    const audio=Buffer.alloc(size,9);
    const pending=transport.transcribe(room,audio,16_000,undefined,signal);
    const {socket}=connections.at(-1)!;
    socket.start();
    answer(socket,0,.125,[validLabel ? 0 : 1]);
    const result=await pending;
    result.rememberOwnerEvidence("sample",labels,{pcm:validAudio?audio:pcm,anchor});
    assert.equal(result.previousOwnerPacket("calibration-a","current"),undefined);
  }
});

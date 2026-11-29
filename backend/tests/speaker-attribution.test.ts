import assert from "node:assert/strict";
import { test } from "node:test";
import { SpeakerAttributionService } from "../src/assistant/speaker-calibration";

const SAMPLE_RATE = 16000;
const MODEL_ID = "speaker-test-model";
type Encoder = ConstructorParameters<typeof SpeakerAttributionService>[0];
type Extract = (pcm: Buffer, sampleRate: number, signal: AbortSignal) => Promise<Float32Array>;

function tone(frequency: number, amplitude: number, seconds = 2, sampleRate = SAMPLE_RATE): Buffer {
  const samples = Math.round(seconds * sampleRate);
  const pcm = Buffer.alloc(samples * 2);
  for (let sample = 0; sample < samples; sample++) {
    pcm.writeInt16LE(Math.round(amplitude * Math.sin(2 * Math.PI * frequency * sample / sampleRate)), sample * 2);
  }
  return pcm;
}

function vector(ownerSimilarity: number): Float32Array {
  const embedding = new Float32Array(192);
  embedding[0] = ownerSimilarity;
  embedding[1] = Math.sqrt(1 - ownerSimilarity ** 2);
  return embedding;
}

// A deterministic stand-in uses the waveform's frequency and ignores its amplitude.
const extractTone: Extract = async (pcm, sampleRate) => {
  let positiveCrossings = 0;
  for (let offset = 2; offset < pcm.length; offset += 2) {
    if (pcm.readInt16LE(offset - 2) <= 0 && pcm.readInt16LE(offset) > 0) positiveCrossings++;
  }
  const frequency = positiveCrossings * sampleRate * 2 / pcm.length;
  return vector(frequency < 270 ? 1 : frequency > 460 ? 0 : 0.47);
};

function service(extract: Extract = extractTone) {
  return new SpeakerAttributionService({ modelId: MODEL_ID, extract } as unknown as Encoder);
}

test("speaker attribution follows voice similarity across volume changes and at equal volume", async () => {
  const speakers = service();
  const profile = await speakers.calibrate(tone(220, 8000).toString("base64"), SAMPLE_RATE);

  assert.equal(profile.model, MODEL_ID);
  assert.equal(profile.embedding.length, 192);
  assert.ok(!Object.hasOwn(profile, "reference_dbfs"));
  assert.equal(await speakers.identify(tone(220, 1000).toString("base64"), SAMPLE_RATE, profile), "user");
  assert.equal(await speakers.identify(tone(220, 8000, 2, 24000).toString("base64"), 24000, profile), "user");
  assert.equal(await speakers.identify(tone(500, 8000).toString("base64"), SAMPLE_RATE, profile), "other");
  assert.equal(await speakers.identify(tone(365, 8000).toString("base64"), SAMPLE_RATE, profile), "unknown");
});

test("speaker attribution abstains for unsupported profiles, short turns, and extraction failures", async () => {
  const enrollment = tone(220, 8000).toString("base64");
  const profile = await service().calibrate(enrollment, SAMPLE_RATE);
  let calls = 0;
  const speakers = service(async () => {
    calls++;
    throw new Error("encoder failed");
  });

  assert.equal(await speakers.identify(enrollment, SAMPLE_RATE, { reference_dbfs: -24, sample_rate: SAMPLE_RATE }), "unknown");
  assert.equal(await speakers.identify(enrollment, SAMPLE_RATE, { ...profile, model: "different-model" }), "unknown");
  assert.equal(await speakers.identify(tone(220, 8000, 0.15).toString("base64"), SAMPLE_RATE, profile), "unknown");
  assert.equal(calls, 0);
  assert.equal(await speakers.identify(enrollment, SAMPLE_RATE, profile), "unknown");
  assert.equal(calls, 1);
  await assert.rejects(speakers.calibrate(enrollment, SAMPLE_RATE));
});

test("speaker attribution abstains when a turn contains two distinct voices", async () => {
  const speakers = service();
  const owner = tone(220, 8000, 3);
  const profile = await speakers.calibrate(owner.toString("base64"), SAMPLE_RATE);
  const mixed = Buffer.concat([owner, tone(500, 8000, 3)]).toString("base64");

  assert.equal(await speakers.identify(mixed, SAMPLE_RATE, profile), "unknown");
});

test("live diarization separates four voices and preserves a guest's tag on return", async () => {
  const frequencies = [200, 400, 600, 800];
  const encode: Extract = async (pcm, rate) => {
    let crossings = 0;
    for (let i = 2; i < pcm.length; i += 2) {
      if (pcm.readInt16LE(i - 2) <= 0 && pcm.readInt16LE(i) > 0) crossings++;
    }
    const hz = crossings * rate * 2 / pcm.length;
    return Float32Array.from(frequencies.map((frequency) => Math.abs(hz - frequency) < 10 ? 1 : 0));
  };
  const speakers = service(encode);
  assert.equal(speakers.modelId, MODEL_ID);
  const owner = await speakers.calibrate(tone(200, 8000).toString("base64"), SAMPLE_RATE);
  const lena = await speakers.calibrate(tone(400, 8000).toString("base64"), SAMPLE_RATE);
  const people = [{ id: "lena", name: "Лена", profile: lena }];
  const guests = [{ tag: 7, embedding: [0, 0, 1, 0] }];
  const pcm = Buffer.concat([200, 400, 600, 800, 600, 800].map((hz) => tone(hz, 6000)));
  const turns = await speakers.analyzeTurns(pcm.toString("base64"), SAMPLE_RATE, owner, people, guests);
  assert.deepEqual(turns.map((turn) => [turn.start_ms, turn.end_ms, turn.speaker, turn.person_name ?? turn.guest_tag]), [
    [0, 2000, "user", undefined], [2000, 4000, "other", "Лена"], [4000, 6000, "other", 7],
    [6000, 8000, "other", 8], [8000, 10000, "other", 7], [10000, 12000, "other", 8],
  ]);
  assert.equal(turns[1].person_id, "lena");
  assert.ok(turns.every((turn) => turn.embedding?.length === 4));
  const later = await speakers.analyzeTurns(tone(800, 6000).toString("base64"), SAMPLE_RATE, owner, people,
    [...guests, { tag: 8, embedding: turns[3].embedding! }]);
  assert.equal(later[0].guest_tag, 8);
});

test("live diarization abstains on mixed or ambiguous voices and ignores other model versions", async () => {
  const speakers = service(async () => Float32Array.of(1, 1, 0));
  const people = [
    { id: "a", name: "A", profile: { model: MODEL_ID, embedding: [1, 0, 0] } },
    { id: "b", name: "B", profile: { model: MODEL_ID, embedding: [0, 1, 0] } },
    { id: "old", name: "Old", profile: { model: "old", embedding: [Math.SQRT1_2, Math.SQRT1_2, 0] } },
  ];
  const audio = tone(220, 8000, 2.5).toString("base64");
  assert.deepEqual(await speakers.analyzeTurns(audio, SAMPLE_RATE, null, people, []), [
    { start_ms: 0, end_ms: 2500, speaker: "unknown" },
  ]);
  const old = await speakers.analyzeTurns(audio, SAMPLE_RATE, null, [people[2]], []);
  assert.equal(old[0].person_id, undefined);
  assert.equal(old[0].guest_tag, 1);
  assert.equal(old[0].speaker, "unknown");
});

test("interruption preserves completed turns and covers the rest of the packet", async () => {
  const abort = new AbortController();
  let calls = 0;
  const speakers = service(async () => {
    if (++calls === 1) return Float32Array.of(1, 0);
    abort.abort();
    return new Promise<Float32Array>(() => {});
  });
  const owner = { model: MODEL_ID, embedding: [1, 0] };
  const turns = await speakers.analyzeTurns(tone(220, 8000, 4).toString("base64"), SAMPLE_RATE, owner, [], [], abort.signal);
  assert.deepEqual(turns, [
    { start_ms: 0, end_ms: 1000, speaker: "user", embedding: [1, 0] },
    { start_ms: 1000, end_ms: 4000, speaker: "unknown" },
  ]);
  assert.equal(calls, 2);
});

test("a profile query exhausting the packet deadline never starts late inference", async (t) => {
  const { recognizeMeetingSpeakers } = await import("../src/assistant/live-speakers");
  const timeout = new AbortController();
  t.mock.method(AbortSignal, "timeout", (ms: number) => {
    assert.equal(ms, 8000);
    return timeout.signal;
  });
  let finishQuery!: () => void;
  const blocked = new Promise<void>(resolve => { finishQuery = resolve; });
  const db = { query: async () => { await blocked; return { rows: [], rowCount: 0 }; } };
  const speakers = service();
  const inference = t.mock.method(speakers, "analyzeTurns");
  const result = recognizeMeetingSpeakers(db, speakers, "session", "", SAMPLE_RATE, undefined, new AbortController().signal);
  timeout.abort();
  assert.deepEqual(await result, []);
  finishQuery();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(inference.mock.callCount(), 0);
});

test("owner speech across two short windows uses two qualified probes without losing PCM coverage", async () => {
  for (const rate of [16_000, 24_000]) {
    const flank = Buffer.alloc(rate * 2 * 0.3);
    const packet = Buffer.concat([flank, tone(220, 8000, 1.4, rate), flank]);
    const inputSizes: number[] = [];
    const speakers = service(async (pcm, rate, signal) => {
      inputSizes.push(pcm.length * 500 / rate);
      return extractTone(pcm, rate, signal);
    });
    const profile = { model: MODEL_ID, embedding: Array.from(vector(1)) };
    const [turn, ...rest] = await speakers.analyzeTurns(packet.toString("base64"), rate, profile, [], []);
    assert.deepEqual(inputSizes, [840, 840]);
    assert.deepEqual([turn.start_ms, turn.end_ms, turn.speaker, rest.length], [0, 2000, "user", 0]);
  }
});

test("boundary recovery abstains on interruptions, named competitors, clipping and separated bursts", async () => {
  const profile = { model: MODEL_ID, embedding: Array.from(vector(1)) };
  const lena = { id: "lena", name: "Лена", profile: { model: MODEL_ID, embedding: Array.from(vector(0)) } };
  const silence = (sec: number) => Buffer.alloc(Math.round(SAMPLE_RATE * sec) * 2);
  const voice = (hz: number) => tone(hz, 8000, 0.7);
  const interrupted = Buffer.concat([silence(0.3), voice(220), voice(500), silence(0.3)]);
  const unknown = [{ start_ms: 0, end_ms: 2000, speaker: "unknown" }];
  const speakers = service();
  assert.deepEqual(await speakers.analyzeTurns(interrupted.toString("base64"), SAMPLE_RATE, profile, [lena], []), unknown);
  const foreign = Buffer.concat([silence(0.3), voice(500), voice(500), silence(0.3)]);
  assert.deepEqual(await speakers.analyzeTurns(foreign.toString("base64"), SAMPLE_RATE, profile, [lena], []), unknown);
  const owner = Buffer.concat([silence(0.3), voice(220), voice(220), silence(0.3)]);
  let side = 1;
  const inconsistent = service(async () => Float32Array.of(0.8, (side *= -1) * 0.6));
  assert.deepEqual(await inconsistent.analyzeTurns(owner.toString("base64"), SAMPLE_RATE,
    { model: MODEL_ID, embedding: [1, 0] }, [], []), unknown);
  const nearDuplicate = { ...lena, profile: { model: MODEL_ID, embedding: Array.from(vector(0.95)) } };
  assert.deepEqual(await speakers.analyzeTurns(owner.toString("base64"), SAMPLE_RATE, profile, [nearDuplicate], []), unknown);
  let calls = 0;
  const noInference = service(async () => { calls++; return vector(1); });
  const distinctBursts = Buffer.concat([silence(0.24), voice(220), silence(0.12), voice(220), silence(0.24)]);
  assert.deepEqual(await noInference.analyzeTurns(distinctBursts.toString("base64"), SAMPLE_RATE, profile, [], []), unknown);
  owner.writeInt16LE(32767, SAMPLE_RATE);
  assert.deepEqual(await noInference.analyzeTurns(owner.toString("base64"), SAMPLE_RATE, profile, [], []), unknown);
  assert.deepEqual(await noInference.analyzeTurns(foreign.toString("base64"), SAMPLE_RATE, null, [lena], []), unknown);
  assert.equal(calls, 0);
});

test("pinned ONNX recovers a synthetic owner's phrase across the live window boundary", {
  skip: process.env.RUN_SPEAKER_ONNX_TEST !== "1" && "requires local speaker model and FFmpeg with flite",
}, async () => {
  const {execFileSync} = await import("node:child_process");
  const {SpeakerEmbeddingService} = await import("../src/assistant/speaker-embedding.service");
  function synth(voice: string, text: string): Buffer {
    return execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i",
      `flite=text=${text}:voice=${voice}`, "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1"]);
  }
  const enrollment = synth("slt", "Before we start the meeting I would like to check the schedule and choose the next date.");
  const phrase = "We should discuss the important details before the meeting begins today.";
  const owner = synth("slt", phrase), other = synth("rms", phrase);
  const bytes = (ms: number) => ms * 32;
  const pad = Buffer.alloc(bytes(320));
  const encoder = new SpeakerEmbeddingService();
  try {
    const concurrent = await Promise.allSettled([owner, other].map(pcm =>
      encoder.extract(pcm.subarray(0,bytes(1200)), SAMPLE_RATE, AbortSignal.timeout(15000))));
    assert.deepEqual(concurrent.map(result => result.status), ["fulfilled", "fulfilled"]);
    const speakers = new SpeakerAttributionService(encoder);
    const { consensus } = await import("../src/assistant/voice-consensus");
    const telegramSamples = [];
    for (const text of [
      "I think Tuesday would work well for both of us.",
      "Could you bring the notes from our last discussion?",
      "It is getting late so we should pick a place soon.",
      "Let us take a look at the delivery details first.",
      "The package is already on the way to the store.",
    ]) telegramSamples.push(await speakers.calibrateRecording(synth("slt", text), SAMPLE_RATE));
    const enrolled = consensus(telegramSamples, 5);
    assert.ok(enrolled);
    assert.equal(await speakers.identify(owner.toString("base64"), SAMPLE_RATE, enrolled), "user");
    assert.notEqual(await speakers.identify(other.toString("base64"), SAMPLE_RATE, enrolled), "user");
    const profile = await speakers.calibrate(enrollment.subarray(bytes(100), bytes(4100)).toString("base64"), SAMPLE_RATE);
    async function check(left: Buffer, right: Buffer, expected: string) {
      const pcm = Buffer.concat([pad, left.subarray(bytes(1000), bytes(1680)), right.subarray(bytes(1680), bytes(2360)), pad]);
      const turns = await speakers.analyzeTurns(pcm.toString("base64"), SAMPLE_RATE, profile, [], []);
      assert.deepEqual(turns.map(t => [t.start_ms, t.end_ms, t.speaker, t.guest_tag]), [[0, 2000, expected, undefined]]);
    }
    await check(owner, owner, "user");
    await check(other, other, "unknown");
    await check(owner, other, "unknown");
    await check(other, owner, "unknown");
  } finally { await encoder.onModuleDestroy(); }
});

test("minute enrollment accepts early stop, checks the end, rejects multiple voices and oversize audio", async () => {
  const speakers = service();
  const minute = tone(220, 8000, 60, 24000);
  const profile = await speakers.calibrateRecording(minute, 24000);
  assert.equal(await speakers.identify(tone(220, 4000).toString("base64"), SAMPLE_RATE, profile), "user");
  assert.deepEqual(await speakers.calibrateRecording(minute.subarray(0, 48000), 24000), profile);
  await assert.rejects(speakers.calibrateRecording(Buffer.concat([minute, Buffer.alloc(2)]), 24000));
  await assert.rejects(speakers.calibrateRecording(Buffer.concat([tone(220, 8000, 55), tone(500, 8000, 5)]), SAMPLE_RATE));
});

test("a new owner enrollment supersedes a duplicate anonymous guest while preserving named competitors", async () => {
  const { SpeakerMatcher } = await import("../src/assistant/speaker-segments");
  const guest = {tag:2, embedding:[1,0], priorEmbedding:[1,0]};
  const updated = new SpeakerMatcher([1,0], [], [guest]);
  assert.equal(updated.match([1,0]).speaker, "user");
  assert.equal(updated.match([0,1]).guest_tag, 3);
  assert.equal(new SpeakerMatcher([1,0], [], [{...guest, priorEmbedding:undefined}]).match([1,0]).speaker, "unknown");
  assert.equal(new SpeakerMatcher([1,0], [], [{...guest,person:{id:"p",name:"Guest"}}]).match([1,0]).speaker, "unknown");
});

test("diarized matching distinguishes a completed attempt from an encoder failure in metrics", async () => {
  const {backendRegistry} = await import("../src/common/metrics");
  const counts = async (outcome:string) => (await backendRegistry.getSingleMetric("voice_backend_stage_attempts_total")!.get())
    .values.find(v=>v.labels.stage==="live_speaker_match" && v.labels.outcome===outcome)?.value ?? 0;
  const success = await counts("ok"), failure = await counts("error");
  const recognize = (engine:SpeakerAttributionService) => engine.analyzeTurns(tone(220,8000).toString("base64"),SAMPLE_RATE,
    {model:MODEL_ID, embedding:Array.from(vector(1))}, [], [], undefined, [{start_ms:0,end_ms:2000,speaker:"unknown",packet_speaker:0}]);
  assert.equal((await recognize(service()))[0].speaker,"user");
  assert.equal((await recognize(service(async()=>{ throw new Error("unavailable"); })))[0].speaker,"unknown");
  assert.equal(await counts("ok"),success+1);
  assert.equal(await counts("error"),failure+1);
});

test("owner calibration retains the matching voice when a single window is inconclusive", async () => {
  const speakers = service();
  const audio = Buffer.concat([tone(350,9000,5),tone(220,8000,35)]);
  let reference:Buffer|undefined;
  const profile = await speakers.calibrateRecording(audio,SAMPLE_RATE,undefined,clip=>{reference=clip;});
  assert.equal(profile.embedding[0],1);
  assert.ok(reference);
  assert.equal(await speakers.identify(reference.toString("base64"),SAMPLE_RATE,profile),"user");
  await assert.rejects(speakers.calibrateRecording(Buffer.concat([tone(500,9000,5),tone(220,8000,35)]),
    SAMPLE_RATE,undefined,()=>{}));
});

test("guest numbers follow the voice across packets in reverse speaking order",async()=>{
  const {SpeakerMatcher}=await import("../src/assistant/speaker-segments");
  const at=(angle:number)=>[Math.cos(angle),Math.sin(angle),0];
  const second=[0,0,1];
  const first=new SpeakerMatcher(undefined,[],[]);
  assert.equal(first.match(second,"wearer_range").guest_tag,undefined); // reserved wearer range
  assert.equal(first.match(at(0)).guest_tag,1);
  assert.equal(first.match(second).guest_tag,2);
  const next=new SpeakerMatcher(undefined,[],[
    {tag:1,embedding:at(0),latestEmbedding:at(0.45)},
    {tag:2,embedding:second}]);
  assert.equal(next.match(second).guest_tag,2);
  assert.equal(next.match(at(0.9)).guest_tag,1);
  const polluted=new SpeakerMatcher(undefined,[],[{tag:1,embedding:at(0),latestEmbedding:second}]);
  assert.notEqual(polluted.match(second).guest_tag,1);
});

test("a separate Scribe voice can start a guest without forcing an ambiguous or named match", async()=>{
  const {SpeakerMatcher}=await import("../src/assistant/speaker-segments");
  const sample=(similarity:number)=>[similarity,Math.sqrt(1-similarity**2)];
  const matcher=new SpeakerMatcher([1,0],[],[]);
  assert.equal(matcher.match(sample(.4)).guest_tag,undefined);
  assert.equal(matcher.match(sample(.55),"separate_voice").guest_tag,undefined);
  assert.equal(matcher.match(sample(.4),"separate_voice").guest_tag,1);
  const named=new SpeakerMatcher(undefined,[{id:"p",name:"Known",embedding:[1,0]}],[]);
  assert.equal(named.match(sample(.4),"separate_voice").guest_tag,undefined);
});

test("two confirmed samples for one guest retain their number and reserve the retired number", async () => {
  const {SpeakerMatcher}=await import("../src/assistant/speaker-segments");
  const matcher=new SpeakerMatcher([1,0,0,0],[],[
    {tag:5,embedding:[0,1,0,0]},
    {tag:5,sourceTag:6,embedding:[0,0,1,0]},
  ]);
  assert.equal(matcher.match([0,1,0,0]).guest_tag,5);
  assert.equal(matcher.match([0,0,1,0]).guest_tag,5);
  assert.equal(matcher.match([1,0,0,0]).speaker,"user");
  assert.equal(matcher.match([0,0,0,1]).guest_tag,7);
});

test("separation from the wearer alone does not establish separation from an existing guest",async()=>{
  const {SpeakerMatcher}=await import("../src/assistant/speaker-segments");
  const matcher=new SpeakerMatcher([1,0,0],[],[{tag:2,embedding:[0,1,0]}]);
  assert.equal(matcher.match([0,.4,Math.sqrt(.84)],"separate_voice").guest_tag,undefined);
});

test("a single unmatched diarized sample cannot allocate a second guest until corroborated",async()=>{
  const {SpeakerMatcher}=await import("../src/assistant/speaker-segments");
  const matcher=new SpeakerMatcher([1,0,0],[],[{tag:1,embedding:[0,1,0]}]);
  const voice=[0,0,1];
  assert.deepEqual(matcher.match(voice,"separate_voice",undefined,false),{speaker:"other"});
  assert.equal(matcher.match(voice,"repeated_voice").guest_tag,2);
});

test("realtime keeps the owner's label on a corroborated continuation within the same sentence", async () => {
  const unit = (...components: number[]) => {
    const norm = Math.hypot(...components);
    return Array.from(new Float32Array(192), (_, i) => (components[i] ?? 0) / norm);
  };
  const owner = unit(1);
  const confirmed = unit(.82,.4,.4);
  const compatible = unit(.31,.78,-.2,.48);
  const incompatible = unit(.28,-.25,.2,1);
  const speakers = service(async (pcm,rate,signal) => {
    if(pcm.length * 500 / rate > 2200) return Float32Array.from(confirmed);
    const toneVoice=(await extractTone(pcm,rate,signal))[0];
    return Float32Array.from(toneVoice===1 ? confirmed : toneVoice===0 ? incompatible : compatible);
  });
  const profile = {model:MODEL_ID,embedding:owner};
  const ranges=[
    {start_ms:0,end_ms:900,speaker:"unknown" as const,packet_speaker:0},
    {start_ms:1420,end_ms:3420,speaker:"unknown" as const,packet_speaker:0,continues_previous:true},
  ];
  const analyze=(first:number, data=ranges, guests: {tag:number;embedding:number[]}[]=[]) => {
    const pcm=Buffer.concat([tone(first,8000,.9),Buffer.alloc(16640),tone(220,8000,2)]).toString("base64");
    return speakers.analyzeTurns(pcm,SAMPLE_RATE,profile,[],guests,undefined,data,undefined,undefined,undefined,[]);
  };
  const joined=await analyze(365);
  assert.deepEqual(joined.map(t=>t.speaker),["user","user"]);
  assert.equal(joined[0].embedding,undefined);
  assert.equal(joined[0].owner_continuation,true);
  const separate=await analyze(365,[ranges[0],{...ranges[1],continues_previous:false}]);
  assert.deepEqual(separate.map(t=>t.speaker),["unknown","user"]);
  const changed=await analyze(500);
  assert.notEqual(changed[0].speaker,"user");
  const knownGuest=await analyze(365,ranges,[{tag:1,embedding:compatible}]);
  assert.equal(knownGuest[0].guest_tag,1);
});

test("realtime can recognize a moderately similar voice when a corroborated owner is clearly closer than known guests", async () => {
  const unit = (...components: number[]) => {
    const norm = Math.hypot(...components);
    return Array.from(new Float32Array(192), (_, i) => (components[i] ?? 0) / norm);
  };
  const wearer = unit(1);
  const anchors = [unit(.72,.62,.25,.15),unit(.69,.65,.2,-.25)];
  const candidate = unit(.43,.65,.2,.6);
  const distinctGuest = {tag:1,embedding:unit(.08,0,0,0,1)};
  const closeGuest = {tag:2,embedding:unit(.15,.64,.2,.7)};
  const speakers = service(async () => Float32Array.from(candidate));
  const profile = {model:MODEL_ID,embedding:wearer};
  const pcm = tone(220,8000,1.28).toString("base64");
  const ranges = [{start_ms:0,end_ms:1280,speaker:"unknown" as const,packet_speaker:0}];
  const analyze = (guests: Array<typeof distinctGuest>) => speakers.analyzeTurns(
    pcm,SAMPLE_RATE,profile,[],guests,undefined,ranges,undefined,undefined,undefined,anchors,
  );
  const [owner] = await analyze([distinctGuest]);
  assert.equal(owner.speaker,"user");
  assert.equal(owner.embedding,undefined);
  const [uncertain] = await analyze([]);
  assert.equal(uncertain.speaker,"unknown");
  const [competing] = await analyze([distinctGuest,closeGuest]);
  assert.notEqual(competing.speaker,"user");
  const [replayed] = await speakers.analyzeTurns(pcm,SAMPLE_RATE,profile,[],[distinctGuest],undefined,ranges,undefined,
    undefined,undefined,[anchors[0],anchors[0]]);
  assert.equal(replayed.speaker,"unknown");
  const [short] = await speakers.analyzeTurns(tone(220,8000,.62).toString("base64"),SAMPLE_RATE,profile,
    [],[distinctGuest],undefined,[{...ranges[0],end_ms:620}],undefined,undefined,undefined,anchors);
  assert.equal(short.speaker,"unknown");
  const mostlySilence = Buffer.concat([tone(220,8000,.62),Buffer.alloc(SAMPLE_RATE*.66*2)]);
  const [incomplete] = await speakers.analyzeTurns(mostlySilence.toString("base64"),SAMPLE_RATE,profile,
    [],[distinctGuest],undefined,ranges,undefined,undefined,undefined,anchors);
  assert.equal(incomplete.speaker,"unknown");
});

test("a confirmed owner sample corroborates a longer reply without promoting a nearby ambiguous voice", async () => {
  const unit = (...components: number[]) => {
    const norm = Math.hypot(...components);
    return Array.from(new Float32Array(192), (_, index) => (components[index] ?? 0) / norm);
  };
  const profile = {model:MODEL_ID,embedding:unit(1)};
  const anchor = unit(.72,.49,.49);
  const long = unit(.46,.88,0);
  const combined = unit(.50,.86,0);
  const short = unit(.40,.40,-.65,.5);
  const stranger = unit(.10,-.4,.3,.85);
  const speakers = service(async (pcm,rate,signal) => {
    const duration = pcm.length * 500 / rate;
    if (duration > 2250) return Float32Array.from(combined);
    if (duration > 1300) return Float32Array.from(long);
    const toneVoice = (await extractTone(pcm,rate,signal))[0];
    return Float32Array.from(toneVoice === 0 ? stranger : short);
  });
  const ranges = [
    {start_ms:0,end_ms:480,speaker:"unknown" as const,packet_speaker:0},
    {start_ms:1080,end_ms:3080,speaker:"unknown" as const,packet_speaker:0,continues_previous:true},
  ];
  const analyze = (frequency: number, ownerAnchors: number[][], guests = [{tag:1, embedding:stranger}]) => {
    const pcm = Buffer.concat([tone(frequency,8000,.48),Buffer.alloc(19200),tone(220,8000,2)]);
    return speakers.analyzeTurns(pcm.toString("base64"),SAMPLE_RATE,profile,[],guests,undefined,ranges,undefined,
      undefined,undefined,ownerAnchors,true);
  };

  const matched = await analyze(220,[anchor]);
  assert.deepEqual(matched.map(turn=>turn.speaker),["unknown","user"]);
  assert.equal(matched[1].embedding,undefined);
  assert.equal(matched[1].owner_continuation,true);
  assert.notEqual((await analyze(500,[anchor]))[0].speaker,"user");
  assert.ok((await analyze(220,[])).every(turn=>turn.speaker!=="user"));
  assert.ok((await analyze(220,[anchor],[{tag:1,embedding:long}])).every(turn=>turn.speaker!=="user"));
});

test("realtime verifies an isolated short reply with a bounded piece of neighboring owner speech", async () => {
  const owner = Array.from(vector(1));
  const uncertain = vector(.52);
  const incompatible = vector(.10);
  incompatible[1] *= -1;
  const direct = vector(.90);
  let combinedCalls = 0;
  const speakers = service(async (pcm, rate) => {
    const duration = pcm.length * 500 / rate;
    if (duration > 1400) return direct;
    if (duration >= 800) {
      combinedCalls++;
      return direct;
    }
    const measured = (await extractTone(pcm,rate,AbortSignal.timeout(1000)))[0];
    return measured === 0 ? incompatible : uncertain;
  });
  const profile = {model:MODEL_ID,embedding:owner};
  const ranges = [
    {start_ms:0,end_ms:1800,speaker:"unknown" as const,packet_speaker:0},
    {start_ms:2380,end_ms:2800,speaker:"unknown" as const,packet_speaker:0},
  ];
  const analyze = (frequency: number, data = ranges, reverse = false, people: Parameters<SpeakerAttributionService["analyzeTurns"]>[3] = []) => {
    const long = tone(220,7900,1.8), reply = tone(frequency,7900,.42), pause = Buffer.alloc(18560);
    const pcm = Buffer.concat(reverse ? [reply,pause,long] : [long,pause,reply]);
    return speakers.analyzeTurns(pcm.toString("base64"),SAMPLE_RATE,profile,people,[],undefined,data,undefined,
      undefined,undefined,[],true);
  };
  const matched = await analyze(220);
  assert.deepEqual(matched.map(turn=>turn.speaker),["user","user"]);
  assert.equal(matched[1].embedding,undefined);
  assert.equal(matched[1].owner_continuation,true);
  assert.equal(combinedCalls,1);

  const preceding = await analyze(220,[{...ranges[1],start_ms:0,end_ms:420},{...ranges[0],start_ms:1000,end_ms:2800}],true);
  assert.deepEqual(preceding.map(turn=>turn.speaker),["user","user"]);
  assert.equal(combinedCalls,2);
  assert.equal((await analyze(510))[1].speaker,"unknown");
  assert.equal((await analyze(220,[ranges[0],{...ranges[1],packet_speaker:1}]))[1].speaker,"unknown");
  const guest = Array.from(vector(.1));
  guest[1] = .75;
  guest[2] = Math.sqrt(1 - .1 ** 2 - .75 ** 2);
  const withRecognizedGuest = await analyze(220,ranges,false,[{id:"guest",name:"Гость",profile:{model:MODEL_ID,embedding:guest}}]);
  assert.deepEqual(withRecognizedGuest.map(turn=>turn.speaker),["user","unknown"]);
  assert.equal(combinedCalls,2);

  const longerAnchor = Buffer.concat([tone(220,7900,5.2),Buffer.alloc(18560),tone(220,7900,.42)]);
  const longerRanges = [
    {...ranges[0],end_ms:5200},
    {...ranges[1],start_ms:5780,end_ms:6200},
  ];
  const recovered = await speakers.analyzeTurns(longerAnchor.toString("base64"),SAMPLE_RATE,profile,[],[],undefined,
    longerRanges,undefined,undefined,undefined,[],true);
  assert.equal(recovered[1].speaker,"user");
  assert.equal(combinedCalls,3);
});

test("a brief unfamiliar realtime turn cannot enroll a new guest", async () => {
  const speakers = service();
  const profile = await speakers.calibrate(tone(220,8000).toString("base64"),SAMPLE_RATE);
  const recognize = async (duration:number, guests: {tag:number;embedding:number[]}[] = []) => {
    const pcm = tone(510,8000,duration/1000);
    const [turn] = await speakers.analyzeTurns(pcm.toString("base64"),SAMPLE_RATE,profile,[],guests,undefined,
      [{start_ms:0,end_ms:duration,speaker:"unknown",packet_speaker:0}],undefined,undefined,undefined,[],true);
    return turn;
  };
  const uncertain = await recognize(940);
  assert.equal(uncertain.speaker,"unknown");
  assert.equal(uncertain.guest_tag,undefined);
  assert.equal(uncertain.embedding,undefined);
  const guest = await recognize(1800);
  assert.equal(guest.speaker,"other");
  assert.equal(guest.guest_tag,1);
  const returning = await recognize(940,[{tag:guest.guest_tag,embedding:guest.embedding!}]);
  assert.equal(returning.guest_tag,guest.guest_tag);
});

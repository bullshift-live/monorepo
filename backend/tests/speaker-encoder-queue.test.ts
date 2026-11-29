import { test } from "node:test";
import assert from "node:assert/strict";
import { AppConfigService } from "../src/config/app-config.service";
import { SpeakerEmbeddingService } from "../src/assistant/speaker-embedding.service";
import { SpeakerEncoderWorker } from "../src/assistant/speaker-encoder-worker";

test("live speech has reserved queue capacity and cancelled inference is removed", async t => {
  const service = new SpeakerEmbeddingService({...new AppConfigService(),speakerEncoderWorkers:1,speakerEncoderQueueSize:2} as AppConfigService);
  const starts: number[] = [];
  let finish!: () => void;
  t.mock.method(SpeakerEncoderWorker.prototype,"extract",async (pcm:Buffer) => {
    starts.push(pcm[0]);
    await new Promise<void>(resolve => { finish=resolve; });
    return Float32Array.of(1);
  });
  const submit = (n:number, priority:"live"|"background", signal=new AbortController().signal) =>
    service.extract(Buffer.from([n]),16000,signal,priority);
  try {
    const active=submit(1,"background");
    const queued=submit(2,"background");
    await assert.rejects(submit(3,"background"),/queue is full/);
    const abort=new AbortController();
    const cancelled=submit(4,"live",abort.signal);
    abort.abort();
    await assert.rejects(cancelled,{name:"AbortError"});
    const live=submit(5,"live");
    finish();
    await active;
    assert.deepEqual(starts,[1,5]);
    finish();
    await live;
    assert.deepEqual(starts,[1,5,2]);
    finish();
    await queued;
  } finally { await service.onModuleDestroy(); }
});

test("cancelling active speech releases the caller while retaining its CPU slot until inference finishes", async t => {
  const service = new SpeakerEmbeddingService({...new AppConfigService(),speakerEncoderWorkers:1} as AppConfigService);
  const starts:number[] = [];
  let done!: () => void;
  t.mock.method(SpeakerEncoderWorker.prototype,"extract",async (pcm:Buffer) => {
    starts.push(pcm[0]);
    await new Promise<void>(resolve => { done=resolve; });
    return Float32Array.of(1);
  });
  const abort=new AbortController();
  const active=service.extract(Buffer.of(1),16000,abort.signal);
  const next=service.extract(Buffer.of(2),16000,new AbortController().signal);
  abort.abort();
  const status=await Promise.race([active.then(()=>"resolved",()=>"cancelled"),new Promise(resolve=>setImmediate(()=>resolve("pending")))]);
  const onlyFirst=starts.slice();
  done();
  await new Promise(resolve => setImmediate(resolve));
  done();
  await next;
  await service.onModuleDestroy();
  assert.equal(status,"cancelled");
  assert.deepEqual(onlyFirst,[1]);
  assert.deepEqual(starts,[1,2]);
});

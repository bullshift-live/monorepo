import "reflect-metadata";
import assert from "node:assert/strict";
import {test} from "node:test";
import {mkdtemp,readFile,readdir,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {wavFromPcm} from "../src/assistant/packet";
import {LiveAudioTest} from "../src/assistant/live-audio-test";

test("local capture is opt-in and scoped, keeps exact input and STT audio through stop and retries",async t=>{
  const dir=await mkdtemp(join(tmpdir(),"g2-audio-test"));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={HOST:"127.0.0.1",LIVE_AUDIO_TEST_DIR:dir,LIVE_AUDIO_TEST_MEETING:"m"};
  for(const [key,value] of Object.entries(env)) {
    const old=process.env[key];process.env[key]=value;t.after(()=>{if(old===undefined) delete process.env[key];else process.env[key]=old;});
  }
  const service=new LiveAudioTest();
  await assert.rejects(service.start("u","other","s"));
  process.env.LIVE_AUDIO_TEST_MEETING="*";
  assert.equal(service.enabled("new-meeting"),true);
  process.env.HOST="0.0.0.0";
  assert.equal(service.enabled("new-meeting"),false);
  process.env.HOST="127.0.0.1";
  const {id}=await service.start("u","m","s");
  const job={meeting_id:"m",session_id:"s",request_id:"request",created_at:new Date()};
  const pcm=Buffer.from([1,2,3,4]),encoded=pcm.toString("base64");
  await assert.rejects(service.append("other","m","s",id,0,encoded));
  await assert.rejects(service.append("u","m","s",id,2,encoded));
  await service.append("u","m","s",id,0,encoded,[{offset:0,ms:301}]);
  await service.append("u","m","s",id,0,encoded);
  assert.equal((await service.stop("u","m","s",id)).bytes,4);
  await assert.rejects(service.append("u","m","s",id,4,encoded));
  const wav=wavFromPcm(pcm,16000);
  await service.transcribe(job,wav,async()=>"ответ");
  await service.transcribe({...job,session_id:"other"},wav,async()=>"другой");
  const files=await readdir(join(dir,id)),stt=files.filter(f=>f.startsWith("stt-")&&f.endsWith(".wav"));
  assert.equal(stt.length,1);
  assert.deepEqual(await readFile(join(dir,id,"reference.wav")),wav);
  assert.deepEqual(await readFile(join(dir,id,stt[0])),wav);
  assert.equal(JSON.parse(await readFile(join(dir,id,stt[0].replace(".wav",".json")),"utf8")).text,"ответ");
});

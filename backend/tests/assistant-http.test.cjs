require("reflect-metadata");
const {test}=require("node:test");
const assert=require("node:assert/strict");
const WebSocket=require("ws");
const {once}=require("node:events");

test("audio packet survives disconnect, resumes results and duplicate packets do not run twice",async()=>{
  process.env.APP_DB_PATH="memory://assistant-ws";
  process.env.AUDIO_BACKEND="whisper";
  const {NestFactory}=require("@nestjs/core");
  const {AppModule}=require("../dist/app.module");
  const {AuthService}=require("../dist/auth/auth.service");
  const {WhisperService}=require("../dist/transcription/whisper.service");
  const {OpenRouterService}=require("../dist/llm/openrouter.service");
  const {RealtimeGateway}=require("../dist/realtime/realtime.gateway");
  const app=await NestFactory.create(AppModule,{logger:false});
  let release;const gate=new Promise(resolve=>release=resolve);let calls=0;
  app.get(WhisperService).transcribe=async(audio)=>{calls++;assert.equal(Buffer.from(audio.buffer).toString("ascii",0,4),"RIFF");await gate;return "Что уточнить по контракту?";};
  app.get(OpenRouterService).isConfigured=()=>true;
  app.get(OpenRouterService).complete=async function*(){yield {event:"token",data:{text:"Уточните сроки поставки."}};yield {event:"done",data:{}};};
  const sockets=[];
  try{
    await app.listen(0,"127.0.0.1");app.get(RealtimeGateway).attach(app.getHttpServer());
    const base=await app.getUrl();
    const account=await app.get(AuthService).authenticateIdentity({provider:"telegram",subject:"12345",name:"Owner"});
    async function connect(){
      const ws=new WebSocket(base.replace("http","ws")+"/api/assistant/live");sockets.push(ws);const events=[];
      ws.on("message",raw=>events.push(JSON.parse(raw.toString())));await once(ws,"open");
      const wait=async(type)=>{for(let i=0;i<500;i++){const index=events.findIndex(e=>e.type===type);if(index>=0)return events.splice(index,1)[0];await new Promise(r=>setTimeout(r,10));}throw new Error("Timeout: "+type+JSON.stringify(events));};
      return {ws,events,wait,send:data=>ws.send(JSON.stringify(data))};
    }
    const first=await connect();first.send({type:"session.start",access_token:account.access_token});
    const ready=await first.wait("session.ready");await first.wait("session.resumed");
    const packet={type:"input.audio",request_id:"speech_1",sample_rate:16000,audio:Buffer.alloc(3200).toString("base64")};
    first.send(packet);assert.equal((await first.wait("request.accepted")).duplicate,false);first.ws.terminate();
    const second=await connect();second.send({type:"session.start",access_token:account.access_token,session_id:ready.session_id,after_event_id:0});
    await second.wait("session.resumed");second.send(packet);assert.equal((await second.wait("request.accepted")).duplicate,true);
    release();const response=await second.wait("response");assert.equal(response.text,"Уточните сроки поставки.");assert.equal(calls,1);
    second.ws.terminate();
    const third=await connect();third.send({type:"session.start",access_token:account.access_token,session_id:ready.session_id,after_event_id:0});
    const replay=await third.wait("response");assert.equal(replay.event_id,response.event_id);await third.wait("session.resumed");
    const sdkFrame={type:"input_audio_buffer.append",request_id:"sdk_speech",sample_rate:16000,audio:Buffer.alloc(1600).toString("base64")};
    third.send({...sdkFrame,seq:1});assert.equal((await third.wait("audio.accepted")).seq,1);
    third.ws.terminate();
    const fourth=await connect();fourth.send({type:"session.start",access_token:account.access_token,session_id:ready.session_id,after_event_id:response.event_id});await fourth.wait("session.resumed");
    fourth.send({type:"input_audio_buffer.commit",request_id:"sdk_speech",frame_count:2});await fourth.wait("error");
    fourth.send({...sdkFrame,seq:0});assert.equal((await fourth.wait("audio.accepted")).duplicate,false);
    fourth.send({...sdkFrame,seq:0});assert.equal((await fourth.wait("audio.accepted")).duplicate,true);
    fourth.send({type:"input_audio_buffer.commit",request_id:"sdk_speech",frame_count:2});await fourth.wait("request.accepted");
    assert.equal((await fourth.wait("response")).request_id,"sdk_speech");assert.equal(calls,2);
    fourth.send({type:"session.close"});await fourth.wait("session.closed");
    const other=await app.get(AuthService).authenticateIdentity({provider:"telegram",subject:"999",name:"Other"});
    const denied=await fetch(base+`/api/assistant/sessions/${ready.session_id}/events`,{headers:{Authorization:`Bearer ${other.access_token}`}});
    assert.equal(denied.status,404);
  }finally{release();for(const ws of sockets)ws.terminate();await app.close();}
});

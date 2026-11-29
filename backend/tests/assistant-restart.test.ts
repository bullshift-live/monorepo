import "reflect-metadata";
import {test} from "node:test";
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {DatabaseService} from "../src/database/database.service";
import {AuthService} from "../src/auth/auth.service";
import {AssistantService} from "../src/assistant/assistant.service";
import {AppConfigService} from "../src/config/app-config.service";
import {WhisperService} from "../src/transcription/whisper.service";
import {OpenRouterService} from "../src/llm/openrouter.service";

test("backend restart recovers processing packet from PostgreSQL and replays durable response",async()=>{
  let db=new DatabaseService();let worker:AssistantService|undefined;let userId:string|undefined;
  const config=new AppConfigService();
  const whisper={} as WhisperService;
  const llm={isConfigured:()=>true,complete:async function*(){yield {event:"token",data:{text:"Уточните сроки."}};yield {event:"done",data:{}};}} as unknown as OpenRouterService;
  try{
    await db.ready;const auth=new AuthService(db);const user=await auth.authenticateIdentity({provider:"telegram",subject:randomUUID(),name:"Owner"});
    userId=user.user.id;
    worker=new AssistantService(db,whisper,llm,config);await worker.onModuleInit();await worker.onModuleDestroy();
    const session=await worker.create(user.user.id);
    const packet={request_id:"one",text:"Что спросить?"};
    await db.query("INSERT INTO assistant_requests(session_id,request_id,packet,hash,status) VALUES($1::uuid,$2,$3::jsonb,'test-hash','processing')",[session.id,"one",JSON.stringify(packet)]);
    await db.onModuleDestroy();db=new DatabaseService();await db.ready;
    worker=new AssistantService(db,whisper,llm,config);await worker.onModuleInit();
    let events=await worker.events(user.user.id,session.id);
    for(let i=0;i<300&&!events.length;i++){await new Promise(r=>setTimeout(r,10));events=await worker.events(user.user.id,session.id);}
    assert.equal(events[0]?.type,"response");assert.equal(events[0].text,"Уточните сроки.");
    assert.deepEqual(await worker.events(user.user.id,session.id,events[0].event_id),[]);
    const row=(await db.query<{packet:unknown;status:string}>("SELECT packet,status FROM assistant_requests WHERE session_id=$1::uuid",[session.id])).rows[0];
    assert.equal(row.packet,null);assert.equal(row.status,"completed");
    await worker.close(user.user.id,session.id);
    assert.equal((await worker.get(user.user.id,session.id)).status,"closed");
  } finally {
    await worker?.onModuleDestroy();
    if (userId) await db.appUser.deleteMany({ where: { id: userId } });
    await db.onModuleDestroy();
  }
});

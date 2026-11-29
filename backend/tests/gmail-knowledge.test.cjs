require("reflect-metadata");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");

test("read and archived mail is shared by the library, live meeting retrieval and Memory with revocable citations",
  {skip:!process.env.MCP_TEST_DATABASE_URL}, async t => {
  const {DatabaseService} = require("../dist/database/database.service");
  const {GmailKnowledgeWorker} = require("../dist/google/gmail-knowledge.worker");
  const {KnowledgeService} = require("../dist/knowledge/knowledge.service");
  const {MemoryLocalSources} = require("../dist/memory/memory-local-sources");
  const db = new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const owner = randomUUID(), other = randomUUID(), id = randomUUID(), meetingId = randomUUID();
  await db.appUser.createMany({data:[owner,other].map(id=>({id,name:"Fixture"}))});
  t.after(async()=>{await db.appUser.deleteMany({where:{id:{in:[owner,other]}}});await db.$disconnect();});
  await db.meeting.create({data:{id:meetingId,userId:owner,title:"Обсуждение поставки",type:"negotiation",goals:["Confirm delivery"]}});
  await db.gmailMailbox.create({data:{id,userId:owner,googleSub:"fixture",email:"fixture@example.test",refreshToken:"fixture"}});
  let mode="normal", baseline=0;
  const message={id:"abc",threadId:"thread",labelIds:[],internalDate:"100000",payload:{
    mimeType:"text/plain",headers:[{name:"Subject",value:"Условия пилота"},{name:"From",value:"Ada <ada@example.test>"}],
    body:{data:Buffer.from("Резерв Иволги составляет 83 дня.").toString("base64url")}}};
  const worker=new GmailKnowledgeWorker(db,{request:async(box,path)=>{
    assert.equal(box.id,id);
    if(path==="profile"){baseline++;return {historyId:"42"};}
    if(path==="messages")return {messages:[{id:"abc"}]};
    if(path==="history")return {historyId:"43",history:[{labelsAdded:[{message:{id:"abc"}}]}]};
    assert.equal(path,"messages/abc");
    return {...message,labelIds:mode==="trash"?["TRASH"]:[]};
  }});
  const library = new KnowledgeService(db,{}, {search:async()=>[],searchMailbox:async()=>[]});
  const memory = new MemoryLocalSources(db,{isConfigured:()=>false},{});
  const run=async()=>{await db.gmailMailbox.update({where:{id},data:{knowledgeDue:new Date(0)}});await worker.tick();};
  const query="Сколько дней составляет резерв Иволги?";
  const hints=()=>library.retrieve(owner,meetingId,query,"automatic",false,new AbortController().signal);
  await run();
  assert.equal(baseline,0);
  await db.gmailMailbox.update({where:{id},data:{knowledgeEnabled:true}});
  await run();
  const [doc]=(await library.list(owner)).items;
  assert.equal(doc.origin,"gmail");
  assert.match((await library.detail(owner,doc.id)).passages[0].text,/83 дня/);
  const hits=await hints();
  assert.equal(hits.length,1);
  assert.match((await library.authorized(owner,meetingId,hits))[0].excerpt,/83 дня/);
  const sources=await memory.search(owner,null,query);
  assert.equal(sources[0].kind,"gmail");
  assert.match(sources[0].quote,/83 дня/);
  assert.deepEqual(await memory.search(other,null,query),[]);
  const {MemoryStore} = require("../dist/memory/memory-store");
  const {MemoryChatService} = require("../dist/memory/memory-chat.service");
  const chat = new MemoryChatService(new MemoryStore(db),memory,{search:async()=>({sources:[],incomplete:false}),resolve:async()=>[]},{
    query:async text=>({local:text,external:text}), answer:async (_query,_language,_history,evidence)=>{
      const mail = evidence.find(row=>row.kind==="gmail");
      assert.match(mail.quote,/83 дня/);
      return [{text:"83 дня",citations:[mail.id]}];
    }});
  const thread = randomUUID();
  const answer = await chat.send(owner,thread,{question:query,request_id:randomUUID(),language:"ru"});
  assert.equal(answer.turns[0].sources[0].kind,"gmail");
  await db.knowledgeItem.update({where:{id:doc.id},data:{enabled:false}});
  await run();
  assert.deepEqual(await hints(),[]);
  assert.deepEqual(await memory.search(owner,null,query),[]);
  await db.knowledgeItem.update({where:{id:doc.id},data:{enabled:true}});
  mode="trash";await run();
  assert.deepEqual((await library.list(owner)).items,[]);
  mode="normal";await run();
  assert.equal((await hints()).length,1);
  await db.gmailMailbox.update({where:{id},data:{knowledgeEnabled:false}});
  assert.deepEqual(await memory.resolve(owner,null,sources),[]);
  assert.equal((await chat.detail(owner,thread)).turns[0].status,"withheld");
  assert.deepEqual(await hints(),[]);
  for(const revoke of [true,false]){
    await db.gmailMailbox.update({where:{id},data:{knowledgeEnabled:true,revoked:false}});
    await run();
    assert.equal((await hints()).length,1);
    if(revoke)await db.gmailMailbox.update({where:{id},data:{revoked:true}});
    else await db.gmailMailbox.delete({where:{id}});
    assert.deepEqual((await library.list(owner)).items,[]);
    assert.deepEqual(await library.authorized(owner,meetingId,hits),[]);
  }
});

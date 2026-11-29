require("reflect-metadata");
const {test} = require("node:test");
const assert = require("node:assert/strict");
const {randomUUID} = require("node:crypto");

test("Gmail sync resumes pages, reconciles expired history, scopes generation and confirms ambiguous sends",{
  skip:!process.env.MCP_TEST_DATABASE_URL,
},async t=>{
  const {DatabaseService}=require("../dist/database/database.service");
  const {GmailSync}=require("../dist/google/gmail-sync.service");
  const {GmailRequestError}=require("../dist/google/gmail-api.service");
  const {GmailReader}=require("../dist/google/gmail-reader.service");
  const db=new DatabaseService({datasourceUrl:process.env.MCP_TEST_DATABASE_URL});
  const owner=randomUUID(),other=randomUUID(),mailboxId=randomUUID();
  await db.appUser.createMany({data:[{id:owner,name:"Gmail sync"},{id:other,name:"Other mailbox"}]});
  t.after(async()=>{await db.appUser.deleteMany({where:{id:{in:[owner,other]}}});await db.$disconnect();});
  await db.gmailMailbox.create({data:{id:mailboxId,userId:owner,googleSub:"sample",email:"owner@example.test",refreshToken:"fixture"}});
  const build=(id,thread,date)=>({id,threadId:thread,internalDate:String(date),labelIds:["UNREAD","INBOX"],snippet:"Sample?",
    payload:{mimeType:"text/plain",body:{data:Buffer.from("Meet on Friday?").toString("base64url")},headers:[
      {name:"From",value:"Sender <from@example.test>"},{name:"Reply-To",value:"to@example.test"},{name:"Message-ID",value:"<"+id+"@example.test>"},{name:"Subject",value:"Same subject"}]}});
  const threads={one:[build("first","one",100)],two:[build("second","two",200)]};
  let mode="pages",phase=0,sends=0,found=false,admission="timeout",sentPayload;
  let threadVersion=1, fullReads=0;
  const prefs={enabled:true,gmailEnabled:true,gmailFilter:"all",gmailLabelIds:[],gmailAlertsSince:0};
  const api={access:async()=>"stub",request:async(box,path,query,body)=>{
    assert.equal(box.userId,owner);
    if(path==="profile")return {historyId:"99"};
    if(path==="messages" && query.q.includes("rfc822msgid"))return {messages:found?[{threadId:"two"}]:[]};
    if(path==="messages") {
      if(mode==="recovery")return {messages:[threads.two[0]]};
      phase++;
      return query.pageToken?{messages:[]}:{messages:[threads.one[0]],nextPageToken:"more"};
    }
    if(path.startsWith("threads/")){
      if(query.fields==="historyId")return {historyId:String(threadVersion)};
      fullReads++;
      return {historyId:String(threadVersion),messages:threads[path.split("/")[1]]};
    }
    if(path==="history"){
      if(mode==="expired")throw new GmailRequestError(404);
      if(mode==="quota")throw new GmailRequestError(429,60000);
      return {historyId:"100",history:[{messages:[threads.two[0]],messagesAdded:[{message:threads.two[0]}]}]};
    }
    if(path==="messages/send"){
      sends++;sentPayload=body;
      if(admission==="timeout")throw new GmailRequestError(503);
      if(admission==="reject")throw new GmailRequestError(429);
      return {id:"delivery"};
    }
    assert.fail("Unexpected request "+path);
  }};
  const preferences={get:async()=>prefs};
  const sync=new GmailSync(db,api,preferences,{scan:async()=>{}});
  const inbox=()=>sync.inbox(owner,new Date(0));
  const due=()=> db.gmailMailbox.update({where:{id:mailboxId},data:{due:new Date(0)}});
  const state=()=> db.gmailMailbox.findUniqueOrThrow({where:{id:mailboxId}});
  assert.deepEqual(await sync.inbox(other,new Date(0)),{connected:false,items:[]});
  const initial=await inbox();
  assert.equal(initial.items.length,1);
  assert.equal(initial.items[0].alert,false);
  assert.equal((await state()).page,"more");
  await inbox();
  assert.equal(phase,2);
  assert.equal((await state()).cursor,"99");
  await due();
  const live=await inbox();
  assert.equal(live.items.length,2);
  assert.equal(live.items[0].alert,true);
  const id=live.items[0].id;
  prefs.enabled=false;
  assert.equal((await inbox()).items[0].alert,false);
  prefs.enabled=true;prefs.gmailAlertsSince=300;
  assert.equal((await inbox()).items[0].alert,false);
  mode="quota";await due();await inbox();
  assert.ok((await state()).due.getTime()-Date.now()>55000);
  assert.equal((await state()).cursor,"100");
  mode="expired";await due();
  assert.deepEqual((await inbox()).items,[]);
  assert.equal((await state()).cursor,null);
  mode="recovery";
  assert.equal((await inbox()).items[0].id,id);
  assert.equal((await inbox()).items[0].alert,false);

  const model={completeJson:async(_,payload,{schemaName})=>{
    const data=JSON.parse(payload);
    if(schemaName==="gmail_summary")return {summary:"Friday meeting"};
    assert.equal(data.selected.body,"Meet on Friday?");
    assert.deepEqual(data.context,[]);
    return {options:["Friday works","What time?","I cannot make it"]};
  }};
  const reader=new GmailReader(db,api,preferences,model,{openRouterModel:"mock"});
  assert.equal((await reader.read(owner,id)).body,"Meet on Friday?");
  const initialReads=fullReads;
  await reader.read(owner,id);
  assert.equal(fullReads,initialReads);
  await assert.rejects(reader.options(other,id),e=>e.getStatus()===404);
  assert.equal((await reader.summary(owner,id,"en")).summary,"Friday meeting");
  let draft=await reader.options(owner,id);
  assert.equal((await reader.options(owner,id)).draft_id,draft.draft_id);
  threadVersion++;
  const replacement=await reader.options(owner,id);
  assert.notEqual(replacement.draft_id,draft.draft_id);
  await assert.rejects(reader.reply(owner,id,draft.draft_id,draft.options[0]),e=>e.getStatus()===400);
  draft=replacement;

  const send=()=>reader.reply(owner,id,draft.draft_id,draft.options[0]);
  await assert.rejects(reader.reply(other,id,draft.draft_id,draft.options[0]),e=>e.getStatus()===400);
  await assert.rejects(reader.reply(owner,id,draft.draft_id,"Modified"),e=>e.getStatus()===400);
  threadVersion++;
  threads.two[0].labelIds=["INBOX"];
  await assert.rejects(send(),e=>e.getStatus()===404);
  threads.two[0].labelIds=["INBOX","UNREAD"];
  threadVersion++;
  draft=await reader.options(owner,id);
  admission="reject";
  await assert.rejects(send(),e=>e.getStatus()===503);
  admission="timeout";
  assert.deepEqual(await send(),{status:"ambiguous"});
  assert.equal(sentPayload.threadId,"two");
  assert.match(Buffer.from(sentPayload.raw,"base64url").toString(),/In-Reply-To: <second@example.test>/);
  assert.deepEqual(await send(),{status:"ambiguous"});
  found=true;
  assert.deepEqual(await send(),{status:"sent"});
  assert.deepEqual(await send(),{status:"sent"});
  assert.equal(sends,2);
  threadVersion++;
  threads.two.push({...build("sent","two",300),labelIds:["SENT"]});
  await assert.rejects(reader.read(owner,id),e=>e.getStatus()===404);
  await reader.dismiss(owner,id);
  assert.equal((await inbox()).items.length,0);
  await assert.rejects(reader.options(owner,id),e=>e.getStatus()===404);
  await db.gmailMailbox.delete({where:{id:mailboxId}});
  assert.equal(await db.gmailDraft.count({where:{id:draft.draft_id}}),0);
});

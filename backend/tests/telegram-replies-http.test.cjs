require("reflect-metadata");
const assert = require("node:assert/strict");
const { randomBytes, randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { Api } = require("teleproto");
const bigInt = require("big-integer");

test("reply uses only this owner's authorized history and enabled sources, and explicit retries deliver one approved Telegram reply", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL = process.env.MCP_TEST_DATABASE_URL;
  const { NestFactory } = require("@nestjs/core");
  const { AppModule } = require("../dist/app.module");
  const { AuthService } = require("../dist/auth/auth.service");
  const { DatabaseService } = require("../dist/database/database.service");
  const { OpenRouterService } = require("../dist/llm/openrouter.service");
  const { TelegramClientService } = require("../dist/telegram/telegram-client.service");
  const app = await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  const db=app.get(DatabaseService);
  const auth=app.get(AuthService);
  const llm=app.get(OpenRouterService);
  const tg=app.get(TelegramClientService);
  const subject=String(randomBytes(6).readUIntBE(0,6)), peer=String(randomBytes(5).readUIntBE(0,5));
  const sessionId=randomUUID(), personId=randomUUID(), strangerId=randomUUID();
  let owner, other;
  try {
    const configured=t.mock.method(llm,"isConfigured",()=>false);
    await app.listen(0,"127.0.0.1");
    owner=await auth.authenticateIdentity({provider:"telegram",subject,name:"Owner"});
    other=await auth.authenticateIdentity({provider:"telegram",subject:randomUUID(),name:"Other"});
    const uid=owner.user.id;
    await db.telegramSession.create({data:{id:sessionId,ownerId:uid,telegramUser:{id:subject},tokenHash:randomBytes(32),
      sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
    await db.appUser.update({where:{id:uid},data:{personalTelegramEnabled:true}});
    await db.person.createMany({data:[{id:personId,userId:uid,name:"Alex",notes:"Written updates."},
      {id:strangerId,userId:uid,name:"Other contact",notes:"Private notes."}]});
    await db.personIdentity.create({data:{userId:uid,personId,provider:"telegram",externalId:peer}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId:peer}});
    await db.telegramContextCursor.updateMany({where:{userId:uid,sessionId,chatId:peer},data:{accessHash:"123",highId:38,checked:true,portraitBootstrapAt:new Date(Date.now()-2*86400000)}});
    await db.telegramContextMessage.createMany({data:[
      {messageId:1,body:"Old owner's words",outgoing:true,sentAt:new Date(Date.now()-400*86400000)},
      {messageId:39,body:"Friday?",outgoing:false,sentAt:new Date(Date.now()-86400000)},
      {messageId:40,body:"Recent reply",outgoing:true,sentAt:new Date()},
      {messageId:41,body:"Still there?"+ " Hello".repeat(90),outgoing:false,sentAt:new Date()},
    ].map(m=>({...m,userId:uid,sessionId,chatId:peer,portraitSourceVerified:true,invitationEligible:true}))});
    await db.knowledgeItem.create({data:{userId:uid,title:"Glossary",kind:"document",
      passages:{create:{ordinal:0,text:"Verified voice requires 30 seconds of audio."}}}});
    for (const [title,enabled,person] of [["Allowed document",true,personId],["Disabled document",false,personId],["Unrelated document",true,strangerId]]) {
      const doc=await db.knowledgeItem.create({data:{userId:uid,personId:person,title,kind:"document",enabled,
        passages:{create:{ordinal:0,text:title,location:"1"}}}});
      await db.knowledgeItem.create({data:{userId:uid,personId:person,kind:"decision",
        title:"Decision from "+title,sourceId:doc.id,date:new Date()}});
    }
    for (const [title,userId,primary,participant,confirmed] of [
      ["Primary meeting",uid,personId,false,true],["Group meeting",uid,strangerId,true,true],
      ["Pending review",uid,strangerId,true,false],["Unrelated meeting",uid,strangerId,false,true],
      ["Other user's meeting",other.user.id,null,false,true],
    ]) {
      await db.meeting.create({data:{id:randomUUID(),userId,personId:primary,title,type:"negotiation",goals:["Discuss updates"],
        ...(participant && {additionalParticipants:{create:{personId,position:0}}}),
        report:{create:{id:randomUUID(),status:"ready",confirmedAt:confirmed?new Date():null,
          payload:{summary:"Original summary"},reviewedPayload:{summary:"Reviewed "+title}}}}});
    }
    const base=(await app.getUrl())+"/api/people/"+personId+"/telegram-replies";
    const request=(suffix,body,account=owner)=>fetch(base+suffix,{
      method:body?"POST":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+account.access_token},
      ...(body&&{body:JSON.stringify(body)}),
    });
    const list=await (await request("")).json();
    assert.deepEqual(list.items.map(r=>r.id),[41,39]);
    assert.equal((await request("?before=2147483648&grant_id="+list.grant_id)).status,200);
    assert.equal((await (await request("",undefined,other)).json()).grant_id,null);
    const input={grant_id:list.grant_id,message_id:39};
    assert.equal((await request("/draft",input,other)).status,404);
    assert.equal((await request("/draft",{...input,message_id:1})).status,404);
    let afterModel=async()=>{};
    configured.mock.mockImplementation(()=>true);
    const model=t.mock.method(llm,"completeJson",async (_system,payload)=>{
      const row=JSON.parse(payload);
      if (row.target.id===49) {
        assert.equal(row.target.text,"Verified voice");
        assert.deepEqual(row.context.knowledge_documents,[{title:"Glossary",excerpt:"Verified voice requires 30 seconds of audio."}]);
        assert.ok(row.messages.some(m=>m.id===49 && m.speaker==="contact" && m.text===row.target.text));
        return {text:"I heard you.",affirmative:"I heard you.",alternatives:["Yes.","Tomorrow?"]};
      }
      if (row.target.id===50) return {text:"Checking now.", affirmative:"Checking now.", alternatives:["In a minute.","Already checked."]};
      assert.ok([39,41].includes(row.target.id));
      assert.deepEqual(row.messages.map(m=>[m.id,m.speaker]),[[1,"owner"],[39,"contact"],[40,"owner"],[41,"contact"]]);
      assert.equal(row.context.notes,"Written updates.");
      assert.deepEqual(row.context.documents.map(doc=>doc.title),["Allowed document"]);
      assert.deepEqual(row.context.decisions.map(d=>d.title),["Decision from Allowed document"]);
      assert.deepEqual(row.context.reports.map(r=>r.summary).sort(),["Reviewed Group meeting","Reviewed Primary meeting"]);
      await afterModel();
      return {text:"Can do.",affirmative:"Can do.",alternatives:["Will check.","Please clarify."]};
    });
    const generated=await request("/draft",input);
    assert.equal(generated.status,201,await generated.clone().text());
    const draft=await generated.json();
    const devices=app.get(require("../dist/devices/devices.service").DevicesService);
    const pairing=await devices.createPairing();
    await devices.pair(uid,pairing.code);
    const {device_token}=await devices.pairingStatus(pairing.poll_token);
    const notifications=(suffix="",data,token=device_token)=>fetch((base.split("/api/")[0])+"/api/glasses/telegram-notifications"+suffix,{
      method:data?"POST":"GET",headers:{"Content-Type":"application/json",Authorization:"Bearer "+token},
      ...(data&&{body:JSON.stringify(data)})});
    const inbox=await (await notifications()).json();
    assert.deepEqual(inbox.items.map(n=>n.message_id).sort(),[39,41]);
    assert.equal(inbox.items.find(i=>i.message_id===41).text,"Still there?"+ " Hello".repeat(90));
    const n=inbox.items.find(i=>i.message_id===41).id;
    const original=inbox.items.find(i=>i.message_id===39).id;
    assert.deepEqual((await (await notifications("",undefined,other.access_token)).json()).items,[]);
    assert.equal(inbox.items[0].quick_replies.length,0);
    const stale=await notifications("/"+n+"/reply",{quick_reply:"received",revision:"outdated"});
    assert.equal(stale.status,400);
    const stream=await fetch(base.split("/api/")[0]+"/api/glasses/telegram-notifications/stream?since="+encodeURIComponent(inbox.items.find(i=>i.id===n).sent_at),{headers:{Authorization:"Bearer "+device_token}});
    const reader=stream.body.getReader();
    let firstEvent="";
    while (!firstEvent.includes(n)) firstEvent+=new TextDecoder().decode((await reader.read()).value);
    assert.match(firstEvent,/telegram.message/);
    assert.ok(!firstEvent.includes(original));
    await reader.cancel();
    assert.equal((await notifications("/"+n+"/reply",{draft_id:draft.id,text:"Can do."})).status,400);
    const worker=app.get(require("../dist/telegram/notification-reply-worker").NotificationReplyWorker);
    let entered, release;
    const generating=new Promise(resolve=>{entered=resolve;});
    const hold=new Promise(resolve=>{release=resolve;});
    afterModel=async()=>{entered();await hold;};
    const before=model.mock.callCount();
    const background=worker.runOnce(n);
    await Promise.race([generating,background.then(()=>{throw Error("No queued notification");})]);
    const foreground=notifications("/"+n+"/options",{});
    release();
    await background;
    const optionsReply=await foreground;
    afterModel=async()=>{};
    assert.equal((await notifications("/"+n+"/options",{})).status,201);
    assert.equal(model.mock.callCount(),before+1);
    assert.equal(optionsReply.status,201,await optionsReply.clone().text());
    const quick=await optionsReply.json();
    assert.deepEqual(quick.options,["Can do.","Will check.","Please clarify."]);
    assert.equal((await notifications("/"+n+"/dismiss",{})).status,201);
    assert.deepEqual((await (await notifications()).json()).items.map(i=>i.id),[original]);
    const dispatch="/"+draft.id+"/send";
    let rpcCalls=0, remoteOriginalAvailable=true;
    let voiceId=900;
    const delivered=new Set();
    t.mock.method(tg,"withSession",async (_session,run)=>run());
    t.mock.method(tg,"authorizedSession",async ()=>({client:{
      getMessages:async (peerId,{ids})=>{
        assert.equal(peerId.userId.toString(),peer);
        if (ids[0]===49) return [new Api.Message({id:49,peerId:new Api.PeerUser({userId:bigInt(peer)}),message:"",date:1700000000,
          media:new Api.MessageMediaDocument({document:new Api.Document({id:bigInt(voiceId),accessHash:bigInt.zero,dcId:2,
          fileReference:Buffer.alloc(0),date:123,mimeType:"audio/ogg",size:bigInt(200),attributes:[new Api.DocumentAttributeAudio({voice:true,duration:3})]})})})];
        assert.deepEqual(ids,[39]);
        if (!remoteOriginalAvailable) return [];
        return [new Api.Message({id:39,peerId:new Api.PeerUser({userId:bigInt(peer)}),message:"Friday?",date:1700000000})];
      },
      invoke:async rpc=>{
        assert.ok(rpc instanceof Api.messages.SendMessage);
        if (rpc.replyTo.replyToMsgId===49) {assert.equal(rpc.message,"I heard you.");return {};}
        assert.equal(rpc.replyTo.replyToMsgId,39);
        assert.equal(rpc.peer.userId.toString(),peer);
        assert.equal(rpc.message,"Friday at noon.");
        rpcCalls++;
        delivered.add(rpc.randomId.toString());
        if (rpcCalls===2) throw Object.assign(new Error("RANDOM_ID_DUPLICATE"),{errorMessage:"RANDOM_ID_DUPLICATE"});
        if (rpcCalls===1) throw new Error("Response lost after provider accepted delivery");
        return {};
      },
    }}));
    assert.equal(rpcCalls,0);
    assert.equal((await request(dispatch,{text:"Friday at noon."})).status,502);
    assert.deepEqual(await (await request("/draft",input)).json(),{id:draft.id,text:"Friday at noon.",status:"pending"});
    assert.equal((await (await request("/"+draft.id)).json()).status,"pending");
    assert.equal((await request(dispatch,{text:"Friday at noon."})).status,502);
    assert.equal((await (await request("/"+draft.id)).json()).status,"pending");
    remoteOriginalAvailable=false;
    const removed=await request(dispatch,{text:"Friday at noon."});
    assert.equal(removed.status,409);
    assert.match((await removed.json()).message,/unconfirmed/);
    assert.equal(rpcCalls,2);
    remoteOriginalAvailable=true;
    assert.equal((await request(dispatch,{text:"Changed"})).status,409);
    assert.equal((await request(dispatch,{text:"Friday at noon."},other)).status,404);
    assert.deepEqual(await (await notifications("/"+original+"/reply",{draft_id:draft.id,text:"Friday at noon."})).json(),{status:"sent"});
    assert.deepEqual(await (await notifications("/"+original+"/reply",{draft_id:draft.id,text:"Friday at noon."})).json(),{status:"sent"});
    assert.equal(rpcCalls,3);
    assert.equal(delivered.size,1);
    assert.equal((await (await request("/draft",input)).json()).status,"sent");
    afterModel=()=>db.knowledgeItem.updateMany({where:{userId:uid,title:"Allowed document"},data:{enabled:false}});
    assert.equal((await request("/draft",{...input,message_id:41})).status,409);
    await db.knowledgeItem.updateMany({where:{userId:uid,title:"Allowed document"},data:{enabled:true}});
    const pendingMessage={userId:uid,sessionId,chatId:peer,messageId:49};
    await db.telegramContextMessage.create({data:{...pendingMessage,sentAt:new Date(),body:"",outgoing:false,
      voiceDocumentId:"900",portraitSourceVerified:false,invitationEligible:true}});
    assert.ok(!(await (await notifications()).json()).items.some(item=>item.message_id===49));
    await db.telegramContextCursor.updateMany({where:{grantId:list.grant_id},data:{highId:49}});
    await db.telegramContextMessage.updateMany({where:pendingMessage,data:{body:"Verified voice"}});
    const voice=(await (await notifications()).json()).items.find(item=>item.message_id===49);
    assert.equal(voice.text,"Verified voice");
    const response=await notifications("/"+voice.id+"/options",{});
    assert.equal(response.status,201,await response.clone().text());
    const voiceDraft=await response.json();
    voiceId=901;
    const approveVoice={draft_id:voiceDraft.id,text:voiceDraft.text};
    assert.equal((await notifications("/"+voice.id+"/reply",approveVoice)).status,409);
    voiceId=900;
    assert.equal((await notifications("/"+voice.id+"/reply",approveVoice)).status,201);
    await db.telegramContextMessage.deleteMany({where:pendingMessage});
    await db.telegramContextMessage.create({data:{userId:uid,sessionId,chatId:peer,messageId:50,sentAt:new Date(),body:"Just checking",
      portraitSourceVerified:true,invitationEligible:true,outgoing:false}});

    const pending=(await (await notifications()).json()).items.find(item=>item.message_id===50);
    assert.equal(await worker.runOnce(pending.id),true);
    const immediate=(await (await notifications()).json()).items.find(item=>item.message_id===50);
    let quickCalls=0;
    const quickSend=t.mock.method(tg,"sendContextualReply",async (_session,_user,_grant,chat,_hash,mid,_body,text,_random,check)=>{
      assert.equal(chat,peer);assert.equal(mid,50);assert.equal(text,immediate.quick_replies[0].text);
      await check();quickCalls++;
    });
    const tap={quick_reply:immediate.quick_replies[0].key,revision:immediate.revision};
    for (let i=0;i<2;i++) assert.deepEqual(await (await notifications("/"+immediate.id+"/reply",tap)).json(),{status:"sent"});
    assert.equal(quickCalls,1);
    quickSend.mock.restore();
    await db.telegramContextMessage.deleteMany({where:{sessionId,chatId:peer,messageId:50}});
    afterModel=()=>db.telegramSelectedChat.deleteMany({where:{sessionId,chatId:peer}});
    const revoked=await request("/draft",{...input,message_id:41});
    assert.equal(revoked.status,404);
    assert.equal((await request(dispatch,{text:"Friday at noon."})).status,404);
    assert.equal(await db.telegramReplyDraft.count({where:{grantId:list.grant_id}}),0);
  } finally {
    try { await db.appUser.deleteMany({where:{id:{in:[owner?.user.id,other?.user.id].filter(Boolean)}}}); }
    finally { await app.close(); }
  }
});

test("selected group notifications reach only the owner and send replies to the original group message", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  process.env.DATABASE_URL=process.env.MCP_TEST_DATABASE_URL;
  const {NestFactory}=require("@nestjs/core");
  const {AppModule}=require("../dist/app.module");
  const {DatabaseService}=require("../dist/database/database.service");
  const {AuthService}=require("../dist/auth/auth.service");
  const {TelegramClientService}=require("../dist/telegram/telegram-client.service");
  const {OpenRouterService}=require("../dist/llm/openrouter.service");
  const app=await NestFactory.create(AppModule,{logger:false,abortOnError:false});
  const db=app.get(DatabaseService), auth=app.get(AuthService), tg=app.get(TelegramClientService);
  const llm=app.get(OpenRouterService);
  const subject=String(randomBytes(5).readUIntBE(0,5)), sessionId=randomUUID(), chat="-1234";
  const users=[];
  try {
    const configured=t.mock.method(llm,"isConfigured",()=>false);
    await app.listen(0,"127.0.0.1");
    const owner=await auth.authenticateIdentity({provider:"telegram",subject,name:"Owner"});users.push(owner.user.id);
    const other=await auth.authenticateIdentity({provider:"telegram",subject:randomUUID(),name:"Other"});users.push(other.user.id);
    await db.appUser.update({where:{id:owner.user.id},data:{personalTelegramEnabled:true}});
    await db.telegramSession.create({data:{id:sessionId,ownerId:owner.user.id,telegramUser:{id:subject},tokenHash:randomBytes(32),
      sessionCiphertext:Buffer.alloc(1),sessionIv:Buffer.alloc(12),sessionAuthTag:Buffer.alloc(16)}});
    await db.telegramSelectedChat.create({data:{sessionId,chatId:chat}});
    await db.$executeRaw`INSERT INTO telegram_personal_invitation_cursors(session_id,chat_id,title,peer,high_id)
      VALUES(${sessionId}::uuid,${chat},'Team','{"kind":"chat","id":"1234"}',5)`;
    await db.$executeRaw`INSERT INTO telegram_group_notification_messages(session_id,chat_id,grant_id,message_id,sender_id,sender_name,outgoing,body,sent_at,reply_to_id,link_preview)
      SELECT session_id,chat_id,grant_id,v.id,'777','Alice',v.outgoing,v.body,now(),CASE WHEN v.id=7 THEN 6 END,CASE WHEN v.id=6 THEN 'Demo presentation' END FROM telegram_personal_invitation_cursors
      CROSS JOIN (VALUES(6,true,'At eleven'),(7,false,'When is the demo?')) v(id,outgoing,body) WHERE session_id=${sessionId}::uuid`;
    const base=(await app.getUrl())+"/api/glasses/telegram-notifications";
    const request=(path="",body,who=owner)=>fetch(base+path,{method:body?"POST":"GET",
      headers:{Authorization:"Bearer "+who.access_token,"Content-Type":"application/json"},...(body&&{body:JSON.stringify(body)})});
    const inbox=await (await request()).json();
    assert.equal(inbox.items.length,1);
    const item=inbox.items[0];assert.equal(item.name,"Team · Alice");assert.equal(item.text,"When is the demo?");
    assert.deepEqual((await (await request("",undefined,other)).json()).items,[]);
    assert.equal((await request("/"+item.id+"/options",{},other)).status,404);
    for (const [userId,title,enabled] of [[owner.user.id,"Schedule",true],[owner.user.id,"Retired",false],[other.user.id,"Foreign",true]]) {
      await db.knowledgeItem.create({data:{userId,title,kind:"document",enabled,
        passages:{create:{ordinal:0,text:"The demo starts at 11 AM."}}}});
    }
    const privatePerson=await db.person.create({data:{userId:owner.user.id,id:randomUUID(),name:"Private"}});
    await db.knowledgeItem.create({data:{userId:owner.user.id,personId:privatePerson.id,title:"Private demo",kind:"document",
      passages:{create:{ordinal:0,text:"Private demo note"}}}});
    configured.mock.mockImplementation(()=>true);
    t.mock.method(llm,"completeJson",async (_prompt,input)=>{
      const ctx=JSON.parse(input);assert.deepEqual(ctx.owner_style_examples,["At eleven"]);
      assert.deepEqual(ctx.knowledge_documents,[{title:"Schedule",excerpt:"The demo starts at 11 AM."}]);
      assert.deepEqual(ctx.target.quoted,{id:6,text:"At eleven",link_preview:"Demo presentation"});
      assert.equal(ctx.target.text,"When is the demo?");return {affirmative:"At eleven",alternatives:["11 AM","Tomorrow at eleven"]};
    });
    const worker=app.get(require("../dist/telegram/notification-reply-worker").NotificationReplyWorker);
    assert.equal(await worker.runOnce(item.id),true);
    assert.equal((await (await request()).json()).items[0].quick_replies[0].text,"At eleven");
    const draft=await (await request("/"+item.id+"/options",{})).json();
    assert.equal(draft.text,"At eleven");
    let sends=0;
    t.mock.method(tg,"authorizedSession",async()=>({client:{
      getMessages:async(peer,{ids})=>{
        assert.ok(peer instanceof Api.InputPeerChat);assert.deepEqual(ids,[7]);
        return [new Api.Message({id:7,peerId:new Api.PeerChat({chatId:bigInt(1234)}),fromId:new Api.PeerUser({userId:bigInt(777)}),message:item.text,date:1})];
      },
      invoke:async rpc=>{assert.equal(rpc.replyTo.replyToMsgId,7);assert.equal(rpc.peer.chatId.toString(),"1234");sends++;return {};},
    }}));
    t.mock.method(tg,"withSession",async (_id,fn)=>fn());
    for(let i=0;i<2;i++){
      const res=await request("/"+item.id+"/reply",{draft_id:draft.id,text:draft.text});
      assert.equal(res.status,201,await res.text());
    }
    assert.equal(sends,1);
    await db.telegramSelectedChat.deleteMany({where:{sessionId,chatId:chat}});
    assert.equal((await request("/"+item.id+"/options",{})).status,404);
  } finally { await db.appUser.deleteMany({where:{id:{in:users}}});await app.close(); }
});

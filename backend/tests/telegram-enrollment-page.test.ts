import "reflect-metadata";
import assert from "node:assert/strict";
import { test } from "node:test";
import bigInt from "big-integer";
import { Api } from "teleproto";
import { ForbiddenException } from "@nestjs/common";
import { TelegramClientService } from "../src/telegram/telegram-client.service";
import type { TelegramSessionStore } from "../src/telegram/telegram-session.store";

function dialog(id: number, flags: Partial<Api.User> = {}) {
  const peer = new Api.InputPeerUser({userId:bigInt(id),accessHash:bigInt(700)});
  const entity = new Api.User({id:bigInt(id),firstName:"Guest " + id,...flags});
  return {id:bigInt(id),inputEntity:peer,entity,isUser:true,title:entity.firstName,dialog:{topMessage:id},date:100};
}

function sample(id: number, flags: Partial<Api.Message> = {}) {
  const document = new Api.Document({id:bigInt(id),accessHash:bigInt(1),dcId:1,fileReference:Buffer.alloc(0),
    date:123,mimeType:"audio/ogg",size:bigInt(3),attributes:[new Api.DocumentAttributeAudio({duration:4,voice:true})]});
  return new Api.Message({id,message:"",date:123,peerId:new Api.PeerUser({userId:bigInt(42)}),
    media:new Api.MessageMediaDocument({document}),...flags});
}

function fixture(client: object) {
  const service = new TelegramClientService({} as TelegramSessionStore);
  Object.assign(service,{authorizedSession:async () => ({client,user:{id:"2000"}})});
  return service;
}

test("background enrollment reads a cold dialog page on another replica and downloads only the private peer's own voice", async () => {
  const dialogs = Array.from({length:50}, (_,i) => dialog(100+i)).concat(dialog(42));
  const messages = [sample(12,{out:true}),sample(11,{fwdFrom:new Api.MessageFwdHeader({date:122})}),
    sample(10,{viaBotId:bigInt(12)}), Object.assign(sample(9),{viaBusinessBotId:bigInt(8)}),
    sample(8,{fromId:new Api.PeerUser({userId:bigInt(99)})}),sample(7,{peerId:new Api.PeerUser({userId:bigInt(99)})}),
    sample(6),sample(5)];
  const downloads: number[] = [], pages: number[] = [];
  const client = {
    async getDialogs(opts:{limit:number;offsetId?:number;offsetPeer?:Api.InputPeerUser}) {
      pages.push(opts.offsetId ?? 0);
      if (opts.offsetId) assert.equal(String(opts.offsetPeer?.userId),"149");
      return dialogs.slice(opts.offsetId ? 50 : 0, (opts.offsetId ? 50 : 0)+opts.limit);
    },
    async getEntity() { return dialogs.at(-1)!.entity; },
    async getMessages(peer:Api.InputPeerUser, opts:{offsetId?:number;filter:unknown}) {
      assert.equal(String(peer.userId),"42");
      assert.ok(opts.filter instanceof Api.InputMessagesFilterVoice);
      return messages.filter(m => !opts.offsetId || m.id<opts.offsetId);
    },
    async *iterDownload(m:Api.Message) { downloads.push(m.id); yield Buffer.from("abc"); },
  };
  const grant = async () => true;
  const first = await fixture(client).readEnrollmentPage("s","42",null,grant);
  assert.equal(first.name,null); assert.ok(first.dialogCursor);
  const second = await fixture(client).readEnrollmentPage("s","42",null,grant,first.dialogCursor);
  assert.equal(second.name,"Guest 42"); assert.deepEqual(second.audio,Buffer.from("abc")); assert.equal(second.before,6);
  const third = await fixture(client).readEnrollmentPage("s","42",second.before,grant,second.dialogCursor);
  assert.deepEqual(third.audio,Buffer.from("abc")); assert.deepEqual(downloads,[6,5]);
  assert.deepEqual(pages,[0,149]);
});

test("background enrollment skips bots, self, deleted users and groups, preserves a voiceless person's name", async () => {
  for (const flags of [{bot:true},{self:true},{deleted:true},{}]) {
    let reads = 0;
    const client = {getDialogs:async () => [dialog(42,flags)],getMessages:async () => {reads++;return []; }};
    const page=await fixture(client).readEnrollmentPage("s","42",null,async()=>true);
    assert.equal(reads,Object.keys(flags).length ? 0 : 1);
    assert.equal(page.name,Object.keys(flags).length ? null : "Guest 42");
  }
  const group=await fixture({}).readEnrollmentPage("s","-42",null,async()=>true);
  assert.equal(group.skip,true);
});

test("revoking selection after retrieving metadata prevents the automatic voice download", async () => {
  let selected=true;
  const client={getDialogs:async () => [dialog(42)],getMessages:async () => {selected=false;return [sample(1)];},
    iterDownload:() => {throw Error("revoked grant read media");}};
  await assert.rejects(fixture(client).readEnrollmentPage("s","42",null,async()=>selected),ForbiddenException);
});

test("metadata-only discovery returns a reusable peer before a voice provider request is needed", async () => {
  let reads=0;
  const client={getDialogs:async () => [dialog(42)],getEntity:async () => dialog(42).entity,
    getMessages:async () => {reads++;return [];}};
  const first=await fixture(client).readEnrollmentPage("s","42",null,async()=>true,null,false);
  assert.equal(first.name,"Guest 42");
  assert.ok(first.dialogCursor);
  assert.equal(reads,0);
  const next=await fixture(client).readEnrollmentPage("s","42",first.before,async()=>true,first.dialogCursor);
  assert.equal(next.name,"Guest 42");
  assert.equal(next.audio,undefined);
  assert.equal(reads,1);
});

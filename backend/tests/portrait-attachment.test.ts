import assert from "node:assert/strict";
import { test } from "node:test";
import bigInt from "big-integer";
import { Api, type TelegramClient } from "teleproto";
import type { StringSession } from "teleproto/sessions";
import { readContextPage } from "../src/telegram/telegram-context-page";
import { extractPortraitAttachment } from "../src/telegram/portrait-attachment";

const doc = {id:"11", name:"guide.md", mime:"text/markdown", size:8};

test("media-only Telegram documentation keeps its message and sender, separately from evidence", async () => {
  const row = new Api.Message({id:71, date: Math.floor(Date.now()/1000), peerId:new Api.PeerUser({userId:bigInt(42)}),
    message:"", media:new Api.MessageMediaDocument({document:new Api.Document({id:bigInt(11), accessHash:bigInt(12),
      fileReference:Buffer.from("r"), date:0, mimeType:doc.mime, size:bigInt(8), dcId:2,
      attributes:[new Api.DocumentAttributeFilename({fileName:doc.name})]})})});
  const client = { getMessages: async () => [row] } as unknown as TelegramClient<StringSession>;
  const cursor = {chat_id:"42", user_id:"u", session_id:"s", grant_id:"g", high_id:0, failures:0,
    before_id:null, read_older:false, access_hash:"1", dialog_offset:null};
  const page = await readContextPage(client,cursor,10);
  assert.deepEqual(page.messages[0]?.attachment,doc);
  assert.equal(page.messages[0].body,"");
  assert.equal(page.messages[0].invitationEligible,false);
  assert.equal((await readContextPage(client,{...cursor,chat_id:"43"},10)).messages.length,0);
  row.noforwards=true;
  assert.equal((await readContextPage(client,cursor,10)).messages.length,0);
});

test("text documentation is extracted locally and photos and PDF pages are interpreted visually", async () => {
  const bytes = Buffer.from("Пример документации");
  const vision = { describeAttachment: async (_model:string, mime:string, _name:string, file:Buffer) => {
    assert.ok(["image/jpeg","application/pdf"].includes(mime));
    assert.equal(file,bytes);
    return "На экране таблица.";
  }};
  const signal = new AbortController().signal;
  assert.equal(await extractPortraitAttachment(doc,bytes,vision,"test",signal),bytes.toString());
  for (const [mime,name] of [["image/jpeg","photo.jpg"],["application/pdf","manual.pdf"]])
    assert.equal(await extractPortraitAttachment({...doc,mime,name},bytes,vision,"test",signal),"На экране таблица.");
});

test("a monthly media rescan stops at the month boundary and preserves the older history bookmark", async () => {
  const row = new Api.Message({id:55, date:Math.floor(Date.now()/1000) - 35*86400,
    peerId:new Api.PeerUser({userId:bigInt(42)}), message:"older text"});
  const offsets: (number|undefined)[] = [];
  const client = {getMessages:async (_peer:unknown, options:{offsetId?:number}) => {
    offsets.push(options.offsetId);
    return options.offsetId===101 ? [row] : [];
  }} as unknown as TelegramClient<StringSession>;
  const cursor = {chat_id:"42", user_id:"u", session_id:"s", grant_id:"g", high_id:100, failures:0,
    before_id:5, read_older:false, access_hash:"1", dialog_offset:null};
  const page = await readContextPage(client,{...cursor,attachment_rescan_resume:100},10);
  assert.equal(page.beforeId,5);
  assert.equal(page.highId,100);
  assert.equal(page.attachmentRescanResume,null);
  assert.deepEqual(offsets,[undefined,101]);
});

test("a photo posted without a caption supplies a bounded JPEG from the selected private chat", async () => {
  const message = new Api.Message({id:91,date:1,peerId:new Api.PeerUser({userId:bigInt(42)}),message:"",
    media:new Api.MessageMediaPhoto({photo:new Api.Photo({id:bigInt(771),accessHash:bigInt(42),dcId:1,date:1,
      fileReference:Buffer.alloc(1),sizes:[new Api.PhotoSize({type:"x", w:640,h:480,size:9123})]})})});
  const client = {getMessages:async () => [message]} as unknown as TelegramClient<StringSession>;
  const cursor = {chat_id:"42", user_id:"u", session_id:"s", grant_id:"g", high_id:0, failures:0,
    before_id:null, read_older:false, access_hash:"1", dialog_offset:null};
  const {messages} = await readContextPage(client,cursor,10);
  assert.deepEqual(messages[0].attachment,{id:"771",mime:"image/jpeg",name:"photo.jpg",size:9123});
});

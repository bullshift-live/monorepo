import assert from "node:assert/strict";
import { test } from "node:test";
import { bodyText, currentText, eligible, loadTextParts, recipient, wireReply, type GmailMail } from "../src/google/gmail-content";

const input:GmailMail = {id:"a",threadId:"t",internalDate:"100",labelIds:["INBOX","UNREAD"],payload:{headers:[
  {name:"From",value:"Sender <sender@example.test>"},{name:"Reply-To",value:"Team <team@example.test>"},
  {name:"Subject",value:"Встреча"},{name:"Message-ID",value:"<selected@example.test>"},{name:"References",value:"<older@example.test>"}]}};
test("Gmail filters require eligible unread inbox mail and match any selected label",()=>{
  const labels=["UNREAD","INBOX","Label_2","CATEGORY_PROMOTIONS"];
  assert.equal(eligible(labels,{gmailFilter:"primary",gmailLabelIds:[]}),false);
  assert.equal(eligible(["UNREAD","INBOX"],{gmailFilter:"primary",gmailLabelIds:[]}),true);
  assert.equal(eligible(labels,{gmailFilter:"all",gmailLabelIds:[]}),true);
  assert.equal(eligible(labels,{gmailFilter:"labels",gmailLabelIds:["Label_1","Label_2"]}),true);
  assert.equal(eligible(labels,{gmailFilter:"labels",gmailLabelIds:[]}),false);
  for (const bad of ["DRAFT","SENT","TRASH","SPAM"]) assert.equal(eligible([...labels,bad],{gmailFilter:"all",gmailLabelIds:[]}),false);
  assert.equal(eligible(["INBOX"],{gmailFilter:"all",gmailLabelIds:[]}),false);
});
test("MIME prefers plain text, preserves original quotes, loads detached inline text and skips file attachments",async()=>{
  const html="<p>Meet &amp; review Friday?</p><img src='https://example.test/pixel'><blockquote>earlier mail</blockquote>";
  const mail={...input,payload:{mimeType:"multipart/mixed",parts:[
    {mimeType:"text/html",body:{attachmentId:"original"}},
    {mimeType:"text/html",filename:"untrusted.html",body:{attachmentId:"file"}}
  ]}};
  const requests:string[]=[];
  await loadTextParts(mail,async id=>{requests.push(id);return Buffer.from(html).toString("base64url");});
  assert.deepEqual(requests,["original"]);
  assert.equal(bodyText(mail),"Meet & review Friday?\nearlier mail");
  assert.equal(currentText(mail),"Meet & review Friday?");
  const plain={mimeType:"text/plain",body:{data:Buffer.from("Yes\n\nOn Tue, Dana wrote:\n> Older").toString("base64url")}};
  assert.equal(currentText({...mail,payload:{mimeType:"multipart/alternative",parts:[...mail.payload.parts,plain]}}),"Yes");
});
test("RFC reply targets valid Reply-To and selected RFC message, rejects injected address",()=>{
  const to=recipient(input);
  assert.equal(to,"team@example.test");
  const raw=Buffer.from(wireReply(input,to,"same-draft","Приду"),"base64url").toString();
  assert.match(raw,/To: team@example.test\r\n/);
  assert.match(raw,/In-Reply-To: <selected@example.test>/);
  assert.match(raw,/References: <older@example.test> <selected@example.test>/);
  assert.match(raw,/Message-ID: <same-draft@bullshift.invalid>/);
  assert.ok(raw.endsWith(Buffer.from("Приду").toString("base64")));
  const malformed=structuredClone(input);
  malformed.payload!.headers![1].value="team@example.test\r\nBcc: attacker@example.test";
  assert.equal(recipient(malformed),"sender@example.test");
});

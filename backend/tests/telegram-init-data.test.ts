import {test} from "node:test";
import assert from "node:assert/strict";
import {createHmac} from "node:crypto";
import {verifyTelegramInitData} from "../src/auth/telegram-init-data";
import {HttpException} from "@nestjs/common";
const bot="12345:test";const now=1800000000;
function signed(fields:Record<string,string>={}) {
  const params=new URLSearchParams({auth_date:String(now),user:JSON.stringify({id:42,first_name:"Alex",language_code:"en"}),...fields});
  const secret=createHmac("sha256","WebAppData").update(bot).digest();
  const data=[...params.entries()].sort(([a],[b])=>a<b?-1:1).map(([key,value])=>`${key}=${value}`).join("\n");
  params.set("hash",createHmac("sha256",secret).update(data).digest("hex"));return params.toString();
}
const invalid=(error:unknown)=>error instanceof HttpException&&error.getStatus()===401;
test("Telegram initData verifies identity, signed extras and clock boundaries",()=>{
  assert.deepEqual(verifyTelegramInitData(signed(),bot,now),{subject:"42",name:"Alex",language:"en"});
  assert.equal(verifyTelegramInitData(signed({signature:"extra"}),bot,now).subject,"42");
  assert.equal(verifyTelegramInitData(signed({auth_date:String(now-300)}),bot,now).subject,"42");
  assert.equal(verifyTelegramInitData(signed({auth_date:String(now+30)}),bot,now).subject,"42");
});
test("Telegram initData rejects tamper, wrong secret, stale timestamps and duplicate fields",()=>{
  for(const data of [signed().replace("Alex","Mallory"),signed()+"&user=other",signed({auth_date:String(now-301)}),signed({auth_date:String(now+31)}),signed()+"&broken=%ZZ","x".repeat(17000)])assert.throws(()=>verifyTelegramInitData(data,bot,now),invalid);
  assert.throws(()=>verifyTelegramInitData(signed(),"wrong",now),invalid);
});
test("Telegram rejects malformed signed identity and missing configuration",()=>{
  for(const user of [{id:-1,first_name:"A"},{id:"42",first_name:"A"},{id:42,first_name:""}])assert.throws(()=>verifyTelegramInitData(signed({user:JSON.stringify(user)}),bot,now),invalid);
  assert.throws(()=>verifyTelegramInitData(signed(),"",now),(error:unknown)=>error instanceof HttpException&&error.getStatus()===503);
});

import test from "node:test"
import assert from "node:assert/strict"
import { Replies } from "../src/features/glasses-inbox/g2-replies.ts"
import { arrivalServices, rotationPeriod } from "../src/features/glasses-inbox/home-arrivals.ts"
import { lensFrame } from "../src/platform/even-hub/lens-frame.ts"

const settled = () => new Promise(resolve => setImmediate(resolve))
const mail = {service:"gmail", externalId:"first", id:"gmail:first", name:"Alex", subject:"Proposal", text:"Preview", quick_replies:[]}

test("the original spans native pages while the summary is pending and after summary failure", async () => {
  let reject
  const body = Array.from({length:13},(_,i)=>"Line " + (i+1)).join("\n")
  const replies = new Replies(async (path, init) => {
    if (!path.endsWith("/summary")) return {body}
    assert.deepEqual(JSON.parse(init.body),{language:"ru"})
    return new Promise((_,fail) => {reject=fail})
  }, undefined, "ru")
  replies.receive(mail)
  replies.open()
  await settled()
  assert.equal(replies.snapshot().stage,"mail-menu")
  replies.mailMenu()
  replies.turnPage(1)
  replies.turnPage(1)
  assert.equal(replies.snapshot().page,2)
  assert.equal(replies.snapshot().lines[12],"Line 13")
  reject(Error("offline"))
  await settled()
  assert.equal(replies.snapshot().mail.summarizing,false)
  assert.equal(replies.snapshot().page,2)
  replies.dispose()
})

test("a summary can be read and a remote read clears the reader", async () => {
  const replies = new Replies(async path => path.endsWith("/summary") ? {summary:"Sign by Friday"} : {body:"Text\n".repeat(16)})
  replies.receive(mail)
  replies.open()
  await settled()
  replies.mailMenu(-1)
  replies.mailMenu()
  assert.deepEqual(replies.snapshot().lines,["Sign by Friday"])
  replies.synchronize([])
  assert.deepEqual(replies.snapshot().items,[])
  replies.dispose()
})

test("Gmail uses the selected message, recipient and same draft for ambiguous reply reconciliation", async () => {
  const sends = []
  const replies = new Replies(async (path, init) => {
    if (path.endsWith("/options")) return {draft_id:"draft-second",recipient:"reply@example.org",options:["Yes","Tomorrow","No"]}
    if (path.endsWith("/reply")) {
      sends.push([path,JSON.parse(init.body)])
      return {status:sends.length === 1 ? "ambiguous" : "sent"}
    }
    return {body:"Please sign."}
  })
  replies.receive(mail)
  replies.receive({...mail,id:"gmail:second",externalId:"second"})
  replies.switchMessage(1)
  replies.open()
  await settled()
  assert.deepEqual(replies.snapshot().lines,["Please sign."])
  replies.mailMenu(1)
  replies.mailMenu()
  await settled()
  replies.choose()
  assert.equal(replies.snapshot().items[0].recipient,"reply@example.org")
  assert.equal(replies.unreadCount(),1)
  replies.undo()
  assert.equal(replies.unreadCount(),2)
  replies.choose()
  replies.confirm()
  await settled()
  replies.switchMessage(1)
  replies.open()
  assert.equal(replies.snapshot().stage,"error")
  replies.retry()
  await settled()
  const expected = ["/api/glasses/gmail-notifications/second/reply",{draft_id:"draft-second",text:"Yes"}]
  assert.deepEqual(sends,[expected,expected])
  replies.dispose()
})

test("busy services share the same header geometry and rotate independently of repeated arrivals", () => {
  const arrivals = [{service:"gmail",until:5000},{service:"telegram",until:5000}]
  assert.deepEqual(arrivalServices(arrivals,0,0,false),["gmail"])
  arrivals.push({service:"gmail",until:6500})
  assert.deepEqual(arrivalServices(arrivals,2000,rotationPeriod,false),["telegram"])
  assert.deepEqual(arrivalServices(arrivals,3000,3000,true),["gmail","telegram"])
  assert.deepEqual(arrivalServices(arrivals,5010,5010,false),["gmail"])
  const slots = ["New Gmail message","New Telegram message","Gmail + Telegram"].map(notice =>
    lensFrame({heading:"Today · 12/12",body:"Meeting",footer:"",notice},"home").map(box=>({...box,content:""})))
  assert.deepEqual(slots[0],slots[1])
  assert.deepEqual(slots[1],slots[2])
})

test("Gmail read failure keeps a retryable preview and hides it after access is lost", async () => {
  let status = 503
  const replies = new Replies(async () => {
    if (status) throw Object.assign(Error("read failed"), {status})
    return {body:"Full message"}
  })
  replies.receive({...mail, text:"A &amp; B"})
  replies.open()
  await settled()
  assert.deepEqual(replies.snapshot().lines, ["A & B"])
  assert.equal(replies.snapshot().mail.failed,"service")
  status = 404
  replies.finishReading()
  await settled()
  assert.deepEqual(replies.snapshot().lines, [])
  assert.equal(replies.snapshot().mail.failed,"unavailable")
  replies.finishReading()
  assert.equal(replies.snapshot().stage,"carousel")
  status = 0
  replies.open()
  await settled()
  assert.deepEqual(replies.snapshot().lines, ["Full message"])
  replies.dispose()
})

test("Gmail Skip message dismisses only the selected notification, without requesting replies", async () => {
  const calls = []
  const replies = new Replies(async path => { calls.push(path); return {body:"Short message"} })
  replies.receive(mail)
  replies.open()
  await settled()
  replies.mailMenu(2)
  replies.mailMenu()
  await settled()
  assert.deepEqual(calls, ["/api/glasses/gmail-notifications/first", "/api/glasses/gmail-notifications/first/dismiss"])
  assert.equal(replies.unreadCount(), 0)
  replies.dispose()
})

test("an edited Telegram message cancels the previously confirmed choice before dispatch", async () => {
  const calls = []
  const replies = new Replies(async path => {
    calls.push(path)
    return {id:"draft", options:["Later"]}
  })
  const original = {id:"telegram:1", service:"telegram", revision:"r1", name:"Alex", text:"Friday?", quick_replies:[{key:"one",text:"Yes"}]}
  replies.receive(original)
  replies.open()
  await settled()
  replies.choose()
  assert.equal(replies.snapshot().stage,"pending")
  replies.receive({...original, revision:"r2", text:"Monday?"})
  replies.confirm()
  assert.equal(replies.snapshot().stage,"carousel")
  assert.equal(replies.snapshot().items[0].text,"Monday?")
  assert.equal(replies.snapshot().options.length,0)
  assert.ok(calls.every(path => !path.endsWith("/reply")))
  replies.dispose()
})

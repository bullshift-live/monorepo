import test from "node:test"
import assert from "node:assert/strict"
import { Replies } from "../src/features/glasses-inbox/g2-replies.ts"

test("undo preserves the notification and a retry keeps the selected payload", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] })
  const calls = []
  let fail = true
  const replies = new Replies(async (path, init) => {
    if (path.endsWith("/options")) return { id: "draft", options: ["Later"] }
    calls.push([path, init.body])
    if (fail) throw Error("offline")
  })
  const item = { id:"1", name:"Alex", text:"Hello", revision:"v1", quick_replies:[{key:"received",text:"OK"}] }
  replies.receive(item)
  replies.receive(item)
  replies.open()
  await Promise.resolve()
  replies.choose()
  t.mock.timers.tick(4999)
  replies.undo()
  t.mock.timers.tick(5)
  assert.equal(calls.length,0)
  replies.choose()
  t.mock.timers.tick(5000)
  await Promise.resolve()
  assert.equal(replies.snapshot().stage,"error")
  fail = false
  replies.retry()
  await Promise.resolve()
  assert.deepEqual(calls,[["/api/glasses/telegram-notifications/1/reply",'{"quick_reply":"received","revision":"v1"}'],calls[0]])
  assert.deepEqual(replies.snapshot().items,[])
  replies.dispose()
})

test("Back to meeting leaves the message available through meeting actions", async () => {
  const replies = new Replies(async () => ({id:"draft",text:"Other"}))
  replies.receive({id:"one",revision:"r",name:"Sam",text:"Hello",quick_replies:[{key:"ok",text:"OK"}]})
  replies.open()
  await Promise.resolve()
  replies.move(-1)
  replies.choose()
  assert.equal(replies.snapshot().stage,"deferred")
  assert.equal(replies.snapshot().items.length,1)
  replies.open()
  assert.equal(replies.snapshot().stage,"choose")
  replies.dispose()
})

test("tap sends once and a failed reply can wait while a second message is answered", async t => {
  t.mock.timers.enable({apis:["setTimeout"]})
  const sent = []
  const replies = new Replies(async (path, init) => {
    if (path.endsWith("/options")) return {id:"draft",text:"Later"}
    sent.push([path,init.body])
    if (sent.length === 1) throw Error("busy")
  })
  const item = {id:"first",revision:"r",name:"Sam",text:"Call?",quick_replies:[{key:"ok",text:"OK"}]}
  replies.receive(item)
  replies.open()
  replies.choose()
  replies.confirm()
  replies.confirm()
  await Promise.resolve()
  replies.deferError()
  assert.equal(replies.snapshot().stage,"deferred")
  replies.receive({...item,id:"second"})
  assert.equal(replies.snapshot().stage,"card")
  replies.open()
  replies.choose()
  replies.confirm()
  await Promise.resolve()
  t.mock.timers.tick(5000)
  assert.equal(replies.snapshot().stage,"deferred")
  replies.open()
  assert.equal(replies.snapshot().stage,"error")
  replies.retry()
  await Promise.resolve()
  assert.equal(sent.length,3)
  assert.match(sent[1][0],/second\/reply$/)
  assert.deepEqual(sent[0],sent[2])
  replies.dispose()
})

test("skipping dismisses just the selected message and ignores its replay", async () => {
  const actions = []
  const replies = new Replies(async path => {
    actions.push(path)
    return {id:"draft",options:[]}
  })
  const item = {id:"skip",revision:"r",name:"Sam",text:"Hi",quick_replies:[{key:"ok",text:"OK"}]}
  replies.receive(item)
  replies.receive({...item,id:"next"})
  replies.open()
  replies.move(1)
  replies.choose()
  await Promise.resolve()
  replies.receive(item)
  assert.deepEqual(replies.snapshot().items.map(n => n.id),["next"])
  assert.deepEqual(actions.map(path => path.split("/").pop()),["options","dismiss"])
  replies.dispose()
})

test("a delivery can fail after recording pauses without stealing the next reply or resending on replay", async () => {
  let reject
  const calls = []
  const replies = new Replies((path) => {
    if (path.endsWith("/options")) return Promise.resolve({id:"draft",options:[]})
    calls.push(path)
    return calls.length === 1 ? new Promise((_,fail) => {reject = fail}) : Promise.resolve()
  })
  const item = {id:"1",name:"A",revision:"r",text:"Hi",quick_replies:[{key:"ok",text:"OK"}]}
  replies.receive(item)
  replies.open()
  replies.choose()
  replies.confirm()
  replies.pause()
  replies.receive(item)
  assert.deepEqual(replies.snapshot().items,[])
  replies.receive({...item,id:"2"})
  replies.open()
  replies.choose()
  reject(Error("offline"))
  await Promise.resolve()
  assert.equal(replies.snapshot().stage,"pending")
  replies.confirm()
  assert.equal(replies.snapshot().stage,"error")
  assert.equal(replies.snapshot().items[0].id,"1")
  replies.retry()
  await Promise.resolve()
  assert.deepEqual(calls,[calls[0],"/api/glasses/telegram-notifications/2/reply",calls[0]])
  replies.dispose()
})

test("unread messages can be revisited while options load, fail, and retry", async () => {
  let resolveFirst
  let attempts = 0
  const replies = new Replies(async path => {
    if (path.includes("/a/") && !resolveFirst) return new Promise(resolve => { resolveFirst = resolve })
    if (path.includes("/b/") && ++attempts === 1) throw Error("offline")
    return {id:"draft", options:["Tomorrow"]}
  })
  for (const id of ["a","b"]) replies.receive({id,revision:"r",name:id,text:"Hi",quick_replies:[]})
  replies.open()
  assert.equal(replies.snapshot().options[0].action,"loading")
  replies.move(2)
  replies.choose()
  assert.equal(replies.snapshot().stage,"carousel")
  replies.switchMessage(1)
  assert.equal(replies.snapshot().items[0].id,"b")
  replies.open()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(replies.snapshot().options[0].action,"reload")
  resolveFirst({id:"old", options:["Stale"]})
  replies.choose()
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(replies.snapshot().selected,0)
  assert.equal(replies.snapshot().options[0].text,"Tomorrow")
  replies.switchMessage(-1)
  assert.deepEqual(replies.snapshot().items.map(item=>item.id),["a","b"])
  replies.dispose()
})

test("a confirmed reply retries a server cooldown once with the identical payload", async t => {
  t.mock.timers.enable({apis:["setTimeout"]})
  const calls = []
  const replies = new Replies(async (path,init) => {
    if (path.endsWith("/options")) return {id:"draft",options:["Yes"]}
    calls.push(init.body)
    if (calls.length === 1) throw Object.assign(Error("rate limited"),{retryAfterSeconds:2})
  })
  replies.receive({id:"a",revision:"r",name:"A",text:"Hi",quick_replies:[{key:"yes",text:"Yes"}]})
  replies.open()
  replies.choose()
  replies.confirm()
  await Promise.resolve()
  t.mock.timers.tick(1999)
  assert.equal(calls.length,1)
  t.mock.timers.tick(1)
  await new Promise(resolve=>setImmediate(resolve))
  assert.deepEqual(calls,[calls[0],calls[0]])
  assert.equal(replies.snapshot().items.length,0)
  replies.dispose()
})

test("session inbox ignores earlier messages and cancels confirmation after a remote read", t => {
  t.mock.timers.enable({apis:["setTimeout"]})
  const requests = []
  const replies = new Replies(async path => {
    requests.push(path)
    return {id:"draft",text:"Later"}
  }, "2026-11-28T12:00:00Z")
  const item = {id:"current",revision:"r",name:"Sam",text:"Call?",quick_replies:[{key:"ok",text:"OK"}]}
  replies.receive({...item,id:"old",sent_at:"2026-11-28T11:59:59Z"})
  replies.receive({...item,sent_at:"2026-11-28T12:00:01Z"})
  replies.receive({...item,id:"next",sent_at:"2026-11-28T12:00:02Z"})
  replies.open()
  replies.choose()
  assert.equal(replies.snapshot().stage,"pending")
  replies.synchronize(["next"])
  t.mock.timers.tick(5001)
  assert.deepEqual(replies.snapshot().items.map(message => message.id),["next"])
  assert.equal(requests.some(path => path.endsWith("/reply")),false)
  replies.synchronize([])
  assert.deepEqual(replies.snapshot().items,[])
  replies.dispose()
})

test("unread count follows confirmation, undo, background dispatch and failed delivery across screens", async () => {
  let rejectSend
  const api = path => path.endsWith("/options") ? Promise.resolve({id:"draft",options:["Yes"]}) :
    new Promise((_,reject)=>{rejectSend=reject})
  const home = new Replies(api)
  const recording = new Replies(api)
  const item = {id:"a",name:"A",revision:"r",text:"Hi",quick_replies:[{key:"ok",text:"OK"}]}
  home.receive(item)
  home.open()
  home.choose()
  const ids=["a","b"]
  assert.equal(home.unreadCount(ids),1)
  home.undo()
  assert.equal(home.unreadCount(ids),2)
  home.choose()
  home.confirm()
  recording.synchronize(ids)
  recording.receive(item)
  assert.equal(recording.unreadCount(ids),1)
  assert.equal(recording.snapshot().items.length,0)
  rejectSend(Error("offline"))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(home.unreadCount(ids),2)
  assert.equal(recording.snapshot().items.length,1)
  home.dispose()
  recording.dispose()
})

import assert from "node:assert/strict"
import test from "node:test"
import {AudioTestCapture} from "../src/features/meeting-recording/audio-test.ts"
test("reference contains every SDK byte before gating, ordered despite a lost ACK, including the tail", async()=>{
  const blocks=new Map()
  let lose=true, closed=false
  const api=async(path,req)=>{
    if(path.endsWith("/audio-test")) return {id:"trace",limit_ms:600000}
    if(path.endsWith("/stop")) {closed=true;return {}}
    const {offset,pcm}=JSON.parse(req.body)
    const data=Buffer.from(pcm,"base64")
    if(blocks.has(offset)) assert.deepEqual(blocks.get(offset),data)
    blocks.set(offset,data)
    if(lose){lose=false;throw Error("lost ack")}
  }
  const trace=await AudioTestCapture.start(api,"meeting","session")
  const pcm=Buffer.alloc(95000)
  for(let i=0;i<pcm.length;i++) pcm[i]=i%255
  trace.append(pcm.subarray(0,45000))
  trace.append(pcm.subarray(45000))
  assert.equal(await trace.finish(),pcm.length/32000)
  assert.deepEqual([...blocks.keys()],[0,32000,64000])
  assert.deepEqual(Buffer.concat([...blocks.values()]),pcm)
  assert.ok(closed)
})

test("the duration limit keeps the last partial block and closes successfully", async () => {
  let received = 0
  const api = async (path, req) => {
    if (path.endsWith("/audio-test")) return {id:"trace", limit_ms:1200}
    if (path.endsWith("/chunk")) received += Buffer.from(JSON.parse(req.body).pcm, "base64").length
  }
  const trace = await AudioTestCapture.start(api, "meeting", "session")
  trace.append(new Uint8Array(32000))
  trace.append(new Uint8Array(12000))
  trace.append(new Uint8Array(640))
  assert.equal(await trace.finish(), 1.2)
  assert.equal(received, 38400)
})

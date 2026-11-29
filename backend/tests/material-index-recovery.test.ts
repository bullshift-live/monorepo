import "reflect-metadata";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { DatabaseService } from "../src/database/database.service";
import { MaterialIndexService } from "../src/meetings/material-index.service";
import type { MaterialEmbeddingsService } from "../src/meetings/material-embeddings.service";

test("an interrupted index is reclaimed, fenced and retried without publishing stale vectors", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 15_000,
}, async () => {
  const db = new DatabaseService({ datasourceUrl: process.env.MCP_TEST_DATABASE_URL });
  const owner = randomUUID(), meeting = randomUUID(), id = randomUUID();
  let start!: () => void, release!: () => void;
  const entered = new Promise<void>(resolve => {start = resolve;});
  const gate = new Promise<void>(resolve => {release = resolve;});
  const service = (embed: () => Promise<number[][]>) => new MaterialIndexService(db,
    { model: "recovery-test", dimensions: 3, embed } as unknown as MaterialEmbeddingsService);
  try {
    await db.appUser.create({data:{id:owner,name:"Index test"}});
    await db.meeting.create({data:{id:meeting,userId:owner,title:"Index",type:"negotiation",goals:[{text:"Index"}]}});
    await db.meetingMaterial.create({data:{id,meetingId:meeting,type:"note",title:"Note",content:"Indexed text",status:"ready"}});
    const first = service(async () => {start(); await gate; return [[1,0,0]];})["runOne"]();
    await entered;
    try {
      await db.meetingMaterial.update({where:{id},data:{indexStartedAt:new Date(0)}});
      await service(async () => [[0,1,0]])["runOne"]();
      const afterRestart = await db.meetingMaterial.findUniqueOrThrow({where:{id}});
      assert.equal(afterRestart.indexStatus,"ready");
    } finally {release(); await first;}
    const chunks = await db.$queryRaw<{v:string}[]>`SELECT embedding::text AS v FROM material_chunks WHERE material_id=${id}::uuid`;
    assert.deepEqual(chunks,[{v:"[0,1,0]"}]);

    await db.meetingMaterial.update({where:{id},data:{indexStatus:"pending"}});
    let calls = 0;
    const unavailable = service(async () => {calls++; throw new Error("provider temporarily down");});
    for (let attempt=0; attempt<5; attempt++) {
      await unavailable["runOne"]();
      const material = await db.meetingMaterial.findUniqueOrThrow({where:{id}});
      assert.equal(material.indexStatus,attempt===4 ? "failed" : "pending");
      await unavailable["runOne"]();
      assert.equal(calls,attempt+1,"a future retry or failed job must not be claimed immediately");
      await db.$executeRaw`UPDATE meeting_materials SET index_retry_at = NULL WHERE id=${id}::uuid`;
    }
  } finally {
    release();
    await db.appUser.deleteMany({where:{id:owner}});
    await db.$disconnect();
  }
});

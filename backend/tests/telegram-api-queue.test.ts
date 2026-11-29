import assert from "node:assert/strict";
import { test } from "node:test";
import { Api, TelegramClient } from "teleproto";
import { RequestState, Session } from "teleproto/network";
import { DatabaseService } from "../src/database/database.service";
import { backendRegistry } from "../src/common/metrics";
import { PostgresTelegramApiAdmission } from "../src/telegram/telegram-api-admission";
import { paceTelegramClient, TelegramApiQueue } from "../src/telegram/telegram-api-queue";
import { isolateTelegramWorkerDatabase } from "./telegram-worker-database";

const url = isolateTelegramWorkerDatabase();

test("two replicas share twenty admissions per rolling second and slow responses do not block dispatch", {skip:!url}, async () => {
  const replicas = [new DatabaseService({datasourceUrl:url}), new DatabaseService({datasourceUrl:url})];
  const queues = replicas.map(db => new TelegramApiQueue(new PostgresTelegramApiAdmission(db)));
  const started: {id:number; at:number}[] = [];
  let release!: () => void;
  const slow = new Promise<void>(resolve => { release = resolve; });
  try {
    const batch = Array.from({length:100}, (_,id) => queues[id%2].run(async () => {
      started.push({id,at:performance.now()});
      if (id === 0) await slow;
    }));
    await Promise.all(batch.slice(1));
    assert.equal(started.length,100);
    for (let i=20; i<started.length; i++) assert.ok(started[i].at-started[i-20].at >= 1000);
    for (const replica of [0,1]) {
      const ids = started.filter(item=>item.id%2===replica).map(item=>item.id);
      assert.deepEqual(ids,[...ids].sort((a,b)=>a-b));
    }
    release();
    await batch[0];
  } finally {
    release();
    await Promise.all(replicas.map(db=>db.$disconnect()));
  }
});

test("waiting for a permit leaves the only database connection free and rechecks cancellation", {skip:!url}, async () => {
  const limitedPool = new URL(url!);
  limitedPool.searchParams.set("connection_limit","1");
  const db = new DatabaseService({datasourceUrl:limitedPool.href});
  try {
    const pg = new PostgresTelegramApiAdmission(db);
    let wake!: () => void;
    const waiting = new Promise<void>(resolve=>{wake=resolve;});
    let attempts = 0;
    const queue = new TelegramApiQueue({tryAcquire:async () => {
      attempts++;
      const wait = await pg.tryAcquire();
      if (wait > 0) wake();
      return wait;
    }});
    await db.$executeRaw`UPDATE telegram_api_clock SET next_at=clock_timestamp()+interval '2 seconds'`;
    let cancelled = false;
    const pending = queue.run(()=>assert.fail("Cancelled request dispatched"),()=>cancelled);
    await waiting;
    const [row] = await db.$queryRaw<{pending:boolean}[]>`SELECT next_at > clock_timestamp() AS pending FROM telegram_api_clock`;
    cancelled = true;
    await assert.rejects(pending,/cancelled/);
    assert.equal(row.pending,true);
    assert.ok(attempts >= 1);
  } finally {await db.$disconnect();}
});

test("transport queues SDK submissions, drops cancelled requests and recovers after a failed admission", async t => {
  const sent: RequestState[] = [];
  t.mock.method(Session.prototype,"addStateToQueue",(state:RequestState)=>{sent.push(state);state.resolve(true);});
  let calls = 0;
  const admission = {tryAcquire:async()=>{ if (++calls === 1) throw new Error("backend offline"); return 0; }};
  const client = paceTelegramClient({} as TelegramClient,new TelegramApiQueue(admission));
  const sender = Object.create(Session.prototype,{opts:{value:{client}}}) as Session;
  const states = Array.from({length:3},()=>new RequestState(new Api.help.GetConfig()));
  states[1].cancelled = true;
  states.forEach(state=>sender.addStateToQueue(state));
  await assert.rejects(states[0].promise,/backend offline/);
  await states[2].promise;
  assert.deepEqual(sent,[states[2]]);
  assert.equal(calls,2);
  const counts = (await backendRegistry.getSingleMetric("voice_backend_stage_attempts_total")!.get()).values;
  for (const outcome of ["ok","error","skipped"]) {
    assert.ok(counts.some(row=>row.labels.stage==="telegram_api_admission" && row.labels.outcome===outcome && row.value>0));
  }
});

import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Client } from "pg";

test("the live notification names only the session and is visible only after commit", {
  skip: !process.env.MCP_TEST_DATABASE_URL, timeout: 10000,
}, async () => {
  const url = process.env.MCP_TEST_DATABASE_URL!;
  const listener = new Client({connectionString:url});
  const writer = new Client({connectionString:url});
  const session = randomUUID(), owner = randomUUID();
  const received: string[] = [];
  const barrier = async () => {
    const marker = randomUUID();
    // pg delivers committed notifications on both channels in order.
    await new Promise<void>((resolve,reject) => {
      const timer = setTimeout(() => reject(new Error("Notification barrier timed out")), 2000);
      const check = (event: {channel:string;payload?:string}) => {
        if (event.channel === "assistant_test_barrier" && event.payload === marker) {
          clearTimeout(timer);
          listener.off("notification",check);
          resolve();
        }
      };
      listener.on("notification",check);
      void listener.query("SELECT pg_notify('assistant_test_barrier',$1)",[marker]).catch(reject);
    });
  };
  try {
    await Promise.all([listener.connect(),writer.connect()]);
    listener.on("notification",event => {
      if (event.channel === "assistant_session_events" && event.payload === session) received.push(event.payload);
    });
    await listener.query("LISTEN assistant_session_events; LISTEN assistant_test_barrier");
    await writer.query("INSERT INTO app_users(id,name) VALUES($1,'Notify test')",[owner]);
    await writer.query("INSERT INTO assistant_sessions(id,user_id) VALUES($1,$2)",[session,owner]);
    const insert = () => writer.query("INSERT INTO assistant_events(session_id,payload) VALUES($1,$2)",[session,{type:"test"}]);
    await writer.query("BEGIN");
    await insert();
    await barrier();
    assert.deepEqual(received,[]);
    await writer.query("ROLLBACK");
    await barrier();
    assert.deepEqual(received,[]);
    await writer.query("BEGIN");
    await insert();
    await insert();
    await writer.query("COMMIT");
    await barrier();
    assert.deepEqual(received,[session]);
  } finally {
    try {
      await writer.query("ROLLBACK");
      await writer.query("DELETE FROM app_users WHERE id=$1",[owner]);
    } finally { await Promise.allSettled([writer.end(),listener.end()]); }
  }
});

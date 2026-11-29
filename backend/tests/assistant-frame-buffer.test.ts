import "reflect-metadata";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { AssistantService } from "../src/assistant/assistant.service";
import { AppConfigService } from "../src/config/app-config.service";
import { DatabaseService, type SqlExecutor } from "../src/database/database.service";
import type { OpenRouterService } from "../src/llm/openrouter.service";
import type { WhisperService } from "../src/transcription/whisper.service";

class ObservedDatabase extends DatabaseService {
  observeRow?: (row: unknown) => void;

  override transaction<T>(callback: (tx: SqlExecutor) => Promise<T>) {
    return super.transaction(tx => callback({
      query: async <R>(sql: string, params?: unknown[]) => {
        const result = await tx.query<R>(sql, params);
        if (this.observeRow) result.rows.forEach(this.observeRow);
        return result;
      },
    }));
  }
}

test("append resumes a partial utterance, enforces its byte limit across concurrent retries and releases the buffer on clear", {
  skip: !process.env.MCP_TEST_DATABASE_URL,
}, async t => {
  const url = new URL(process.env.MCP_TEST_DATABASE_URL!);
  const admin = new DatabaseService({ datasourceUrl: url.href });
  const schema = "frame_test_" + randomUUID().replaceAll("-", "");
  url.searchParams.set("schema", schema);
  const db = new ObservedDatabase({ datasourceUrl: url.href });
  const owner = randomUUID();
  await admin.query(`CREATE SCHEMA ${schema}`);
  t.after(async () => {
    await db.$disconnect();
    try { await admin.query(`DROP SCHEMA ${schema} CASCADE`); }
    finally { await admin.$disconnect(); }
  });
  async function migrate(name: string) {
    const sql = await readFile(`prisma/migrations/${name}/migration.sql`, "utf8");
    execFileSync(process.execPath, [require.resolve("prisma/build/index.js"), "db", "execute", "--stdin", "--schema", "prisma/schema.prisma"], {
      input: `SET search_path TO ${schema}, public;\n` + sql,
      env: { ...process.env, DATABASE_URL: url.href },
    });
  }
  await migrate("20261124000000_initial");
  await db.query("INSERT INTO app_users(id,name) VALUES ($1::uuid,'Frame test')", [owner]);
  const assistant = new AssistantService(db, {} as WhisperService,
    { isConfigured: () => true } as OpenRouterService, new AppConfigService());
  const { id } = await assistant.create(owner);
  const frame = { request_id: "partial", seq: 0, audio: Buffer.alloc(1024 * 1024 - 4, 42).toString("base64"), sample_rate: 16000 };

  const tiny = Buffer.from([1, 2]).toString("base64");
  const legacyInsert = (seq: number, audio: string) => db.query(
    "INSERT INTO assistant_audio_frames(session_id,request_id,seq,audio,sample_rate) VALUES ($1::uuid,$2,$3,$4,$5)",
    [id, frame.request_id, seq, audio, frame.sample_rate]);
  await legacyInsert(0, frame.audio);
  await migrate("20261126220000_live_frame_accounting");
  // A previous backend instance can still append during a rolling deployment.
  await legacyInsert(3, tiny);
  const append = (patch: Partial<typeof frame>) => assistant.appendFrame(owner, id, { ...frame, ...patch });
  // Observe what PostgreSQL actually sends back, regardless of SQL spelling.
  let previousPayloadReturned = false;
  db.observeRow = row => {
    if (row && typeof row === "object" && Object.values(row).includes(frame.audio)) previousPayloadReturned = true;
  };
  assert.equal((await append({})).duplicate, true);
  await assert.rejects(append({ audio: tiny }), /different frame/);
  await assert.rejects(append({ seq: 1, audio: tiny, sample_rate: 24000 }), /rate must match/);
  await assert.rejects(append({ seq: 1, audio: tiny, request_id: "other" }), /current utterance/);

  // The two distinct, valid frames race for the final two bytes available.
  const results = await Promise.allSettled([append({ seq: 1, audio: tiny }), append({ seq: 2, audio: tiny })]);
  db.observeRow = undefined;
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  const failure = results.find(result => result.status === "rejected");
  assert.match(String(failure?.reason), /exceeds 1 MiB/);
  assert.equal(previousPayloadReturned, false, "append returned buffered PCM from PostgreSQL");

  await assistant.clearFrames(owner, id);
  assert.equal((await append({ request_id: "next", sample_rate: 24000 })).duplicate, false);
  await db.query("DELETE FROM assistant_sessions WHERE id=$1::uuid", [id]);
  const remaining = await db.query("SELECT seq FROM assistant_audio_frames WHERE session_id=$1::uuid", [id]);
  assert.deepEqual(remaining.rows, []);
  // Reuse the ID to expose any counter left behind by session deletion.
  await db.query("INSERT INTO assistant_sessions(id,user_id) VALUES ($1::uuid,$2::uuid)", [id, owner]);
  assert.equal((await append({ request_id: "fresh" })).duplicate, false);
});

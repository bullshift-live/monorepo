import { after, before } from "node:test";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Client } from "pg";
import { DatabaseService } from "../src/database/database.service";

/** Workers claim globally. Keep their queues and the actual migration triggers private to this test file. */
export function isolateTelegramWorkerDatabase() {
  const source = process.env.MCP_TEST_DATABASE_URL;
  if (!source) return undefined;
  const schema = "invitation_test_" + randomUUID().replaceAll("-", "");
  const url = new URL(source);
  url.searchParams.set("schema", schema);
  const admin = new DatabaseService({ datasourceUrl: source });
  before(async () => {
    await admin.$executeRawUnsafe(`CREATE SCHEMA "${schema}"`);
    const migrations = (await readdir("prisma/migrations", {withFileTypes:true}))
      .filter(entry => entry.isDirectory()).map(entry => entry.name).sort();
    const client = new Client({ connectionString: source });
    await client.connect();
    try {
      await client.query(`SET search_path TO "${schema}", public`);
      for (const name of migrations) {
        await client.query(await readFile(`prisma/migrations/${name}/migration.sql`, "utf8"));
      }
    } finally {
      await client.end();
    }
  });
  after(async () => {
    try { await admin.$executeRawUnsafe(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
    finally { await admin.$disconnect(); }
  });
  return url.href;
}

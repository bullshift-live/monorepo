require("dotenv").config({ quiet: true });
const { existsSync } = require("node:fs");
const { join } = require("node:path");
const { PGlite, types } = require("@electric-sql/pglite");
const { PrismaClient } = require("@prisma/client");

const sources = [
  { label: "application", path: process.env.APP_DB_PATH?.trim() || join(process.cwd(), ".data", "application-db") },
  { label: "telegram", path: process.env.TELEGRAM_SESSION_DB_PATH?.trim() || join(process.cwd(), ".data", "telegram-db") },
];
const tables = [
  "app_users", "app_sessions", "auth_identities", "devices", "device_pairings", "browser_handoffs",
  "people", "meetings", "assistant_sessions", "assistant_requests", "assistant_events",
  "assistant_audio_frames", "google_oauth_flows", "google_connections", "telegram_sessions", "telegram_selected_chats",
];
const postgresTypes = new Map([
  ["uuid", "uuid"], ["int8", "bigint"], ["int4", "integer"], ["bool", "boolean"],
  ["text", "text"], ["bytea", "bytea"], ["jsonb", "jsonb"], ["timestamptz", "timestamptz"],
]);

// Retain the exact SQL representations of large integers, timestamps, and JSON numbers.
const sourceParsers = Object.fromEntries(
  [types.INT8, types.TIMESTAMPTZ, types.JSONB].map((type) => [type, (value) => value])
);

async function readSource(source, databases) {
  const db = new PGlite(source.path, { parsers: sourceParsers });
  databases.push(db);
  await db.waitReady;
  const batches = new Map();
  for (const table of tables) {
    const exists = await db.query("SELECT to_regclass($1) AS name", [`public.${table}`]);
    if (!exists.rows[0]?.name) continue;
    const { fields, rows } = await db.query(`SELECT * FROM "${table}"`);
    const columns = fields.map(({ name }) => name);
    if (table === "google_oauth_flows") {
      // Flows without a browser binding are unusable in the current OAuth implementation.
      if (!columns.includes("browser_hash")) columns.push("browser_hash");
      for (const row of rows) row.browser_hash ??= "";
    }
    batches.set(table, { columns, rows });
  }
  return batches;
}

async function insertTable(tx, table, batches) {
  const existing = await tx.$queryRawUnsafe(`SELECT EXISTS(SELECT 1 FROM "${table}") AS present`);
  if (existing[0].present) throw new Error(`Target PostgreSQL database must be empty: ${table} contains rows`);

  const schema = await tx.$queryRaw`
    SELECT column_name, udt_name FROM information_schema.columns
    WHERE table_schema=current_schema() AND table_name=${table}
  `;
  const columnTypes = new Map(schema.map(({ column_name, udt_name }) => [column_name, postgresTypes.get(udt_name)]));
  let count = 0;
  for (const { columns, rows } of batches) {
    const values = columns.map((column, index) => {
      const cast = columnTypes.get(column);
      if (!cast || !/^[a-z_][a-z0-9_]*$/.test(column)) {
        throw new Error(`Unsupported column in legacy table ${table}: ${column}`);
      }
      return `$${index + 1}::${cast}`;
    }).join(", ");
    const names = columns.map((column) => `"${column}"`).join(", ");
    const statement = `INSERT INTO "${table}" (${names}) VALUES (${values})`;
    for (const row of rows) {
      await tx.$executeRawUnsafe(statement, ...columns.map((column) => row[column]));
    }
    count += rows.length;
  }
  return count;
}

async function main() {
  const availableSources = sources.filter(({ path }) => existsSync(path));
  if (!availableSources.length) throw new Error("No PGlite source directories found. Set APP_DB_PATH or TELEGRAM_SESSION_DB_PATH.");
  if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to the target PostgreSQL database");
  const prisma = new PrismaClient();
  const databases = [];
  try {
    const sourceBatches = new Map();
    for (const source of availableSources) {
      sourceBatches.set(source.label, await readSource(source, databases));
    }
    if (![...sourceBatches.values()].some((batches) => batches.size)) {
      throw new Error("No supported tables found in PGlite sources");
    }
    const sourceCounts = Object.fromEntries([...sourceBatches].map(([label, batches]) => [
      label, Object.fromEntries([...batches].map(([table, { rows }]) => [table, rows.length])),
    ]));
    const imported = await prisma.$transaction(async (tx) => {
      const counts = {};
      for (const table of tables) {
        const batches = [...sourceBatches.values()].flatMap((source) => source.has(table) ? [source.get(table)] : []);
        if (batches.length) counts[table] = await insertTable(tx, table, batches);
      }
      if (counts.assistant_events > 0) {
        const [{ id }] = await tx.$queryRaw`SELECT MAX("id") AS id FROM "assistant_events"`;
        await tx.$queryRaw`SELECT setval(pg_get_serial_sequence('assistant_events','id'), ${id}::bigint)`;
      }
      return counts;
    }, { timeout: 120_000, maxWait: 10_000 });
    console.log("Source rows:", JSON.stringify(sourceCounts));
    console.log("Imported rows:", JSON.stringify(imported));
    console.log("Keep the old PGlite directories until the app and session data have been verified.");
  } finally {
    await Promise.all(databases.map((db) => db.close()));
    await prisma.$disconnect();
  }
}

main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });

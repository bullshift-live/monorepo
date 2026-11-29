// Run inside the local development backend container, with its configured database.
require("reflect-metadata");
const { randomUUID } = require("node:crypto");
const { DatabaseService } = require("../dist/database/database.service");
const { AuthService } = require("../dist/auth/auth.service");

async function main() {
  const databaseUrl = new URL(process.env.DATABASE_URL);
  if (process.env.NODE_ENV === "production" || !["localhost", "127.0.0.1", "[::1]", "postgres"].includes(databaseUrl.hostname)) {
    throw new Error("Use the local development database to create a test account.");
  }
  const database = new DatabaseService();
  try {
    const user = await database.appUser.create({ data: { id: randomUUID(), name: "Local test account" } });
    try {
      const session = await new AuthService(database).issueSessionForUser(user.id);
      process.stdout.write(session.access_token + "\n");
    } catch (error) {
      await database.appUser.delete({ where: { id: user.id } });
      throw error;
    }
  } finally {
    await database.onModuleDestroy();
  }
}

main().catch(() => {
  console.error("Could not create a test account. Check the local database, migrations and backend build.");
  process.exitCode = 1;
});

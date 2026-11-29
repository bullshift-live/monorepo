require("dotenv").config({ quiet: true });
const { spawnSync } = require("node:child_process");

const mode = process.env.AUDIO_BACKEND || "whisper";
if (!["openrouter", "whisper"].includes(mode)) {
  console.error("AUDIO_BACKEND must be openrouter or whisper");
  process.exit(1);
}
const postgres = spawnSync("docker", ["compose", "up", "-d", "--wait", "postgres"], { stdio: "inherit" });
if (postgres.status !== 0) process.exit(postgres.status || 1);
const migration = spawnSync("npm", ["run", "db:migrate"], { stdio: "inherit" });
if (migration.status !== 0) process.exit(migration.status || 1);
if (mode === "whisper") {
  const docker = spawnSync("docker", ["compose", "--profile", "whisper", "up", "-d", "--build", "whisper"], { stdio: "inherit" });
  if (docker.status !== 0) process.exit(docker.status || 1);
}
const app = spawnSync("npm", ["run", "dev"], { stdio: "inherit" });
process.exit(app.status ?? (app.signal === "SIGINT" ? 130 : 1));

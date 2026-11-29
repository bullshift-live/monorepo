#!/usr/bin/env node
// Download the same pinned artifact that the Docker image bundles.
require("dotenv/config");
const { createHash } = require("node:crypto");
const { createReadStream, createWriteStream } = require("node:fs");
const { mkdir, mkdtemp, rename, rm } = require("node:fs/promises");
const { dirname, join, resolve } = require("node:path");
const { pipeline } = require("node:stream/promises");

const modelUrl = "https://huggingface.co/soulmachine/evertranscript-redimnet2-b3-vox2-lm/resolve/b34b98f7a6c821d3775e878209e03b5bcf4a3a4d/redimnet2-b3-vox2-lm.onnx";
const expectedHash = "dcecdce7d52bbd4739b24d0874359ec564d43f4b3a392f0104f505593b566d41";
const modelPath = resolve(process.env.SPEAKER_EMBEDDING_MODEL_PATH?.trim() || ".data/speaker-embedding.onnx");

async function checksum(path) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
}

async function provision() {
  try {
    if (await checksum(modelPath) === expectedHash) return;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const directory = dirname(modelPath);
  await mkdir(directory, { recursive: true });
  const temp = await mkdtemp(join(directory, ".speaker-model-"));
  try {
    const download = await fetch(modelUrl, { signal: AbortSignal.timeout(120_000) });
    if (!download.ok || !download.body) throw new Error(`Download failed (HTTP ${download.status})`);
    const staged = join(temp, "model.onnx");
    await pipeline(download.body, createWriteStream(staged, { flags: "wx" }));
    if (await checksum(staged) !== expectedHash) throw new Error("Downloaded speaker model failed SHA-256 verification");
    await rename(staged, modelPath);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

provision().then(() => console.log(`Speaker model verified at ${modelPath}`)).catch((error) => {
  console.error(error.message, error.cause?.message ?? "");
  process.exitCode = 1;
});

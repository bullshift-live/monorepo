import { simulatorMicrophone } from "./scripts/simulator-microphone";
import react from "@vitejs/plugin-react";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createGzip } from "node:zlib";
import { extname, join, normalize } from "node:path";
import { defineConfig, loadEnv, type Connect, type Plugin } from "vite";

/* The Quiet Lens pitch deck lives in ./thequietlens, outside public/, so it never lands in the Even Hub package.
   This serves it as plain static files at /thequietlens (dev server and preview). */
const DECK_DIR = join(process.cwd(), "thequietlens");
const DECK_TYPES: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".json": "application/json" };
const deckMiddleware: Connect.NextHandleFunction = (req, res, next) => {
  const url = (req.url || "").split("?")[0];
  if (url === "/thequietlens") { res.statusCode = 301; res.setHeader("Location", "/thequietlens/" + (req.url || "").slice(url.length)); res.end(); return; }
  if (!url.startsWith("/thequietlens/")) return next();
  const rel = normalize(decodeURIComponent(url.slice("/thequietlens/".length)) || "index.html").replace(/^(\.\.[/\\])+/, "");
  const file = join(DECK_DIR, rel);
  if (!file.startsWith(DECK_DIR) || !existsSync(file) || !statSync(file).isFile()) return next();
  res.setHeader("Content-Type", DECK_TYPES[extname(file)] || "application/octet-stream");
  // vendor/ (the pinned three.js bundle) never changes under its name; the deck itself must update at once
  res.setHeader("Cache-Control", rel.startsWith("vendor/") ? "public, max-age=604800" : extname(file) === ".json" ? "public, max-age=3600" : "no-cache");
  // the dev server sends files raw; three.js and the models shrink 4-5x gzipped
  if (extname(file) !== ".html" && /\bgzip\b/.test(String(req.headers["accept-encoding"] || ""))) {
    res.setHeader("Content-Encoding", "gzip"); res.setHeader("Vary", "Accept-Encoding");
    createReadStream(file).pipe(createGzip()).pipe(res); return;
  }
  createReadStream(file).pipe(res);
};
const quietLensDeck = (): Plugin => ({
  name: "the-quiet-lens-deck",
  configureServer(server) { server.middlewares.use(deckMiddleware); },
  configurePreviewServer(server) { server.middlewares.use(deckMiddleware); },
});

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), ["BACKEND_URL", "VITE_BACKEND_ORIGIN"]);
  const target = process.env.BACKEND_URL || env.BACKEND_URL || process.env.VITE_BACKEND_ORIGIN || env.VITE_BACKEND_ORIGIN || "http://127.0.0.1:8000";
  return {
    plugins: [react(), quietLensDeck(), ...(process.env.SIMULATOR_PULSE_SOURCE ? [simulatorMicrophone(process.env.SIMULATOR_PULSE_SOURCE)] : [])],
    // The QR worker starts after the camera returns. Lazy optimization would reload the login page mid-scan.
    optimizeDeps: { include: ["jsqr", "onnxruntime-web/wasm"] },
    server: {
      host: true,
      allowedHosts: ["bullshift.live", ...(process.env.RAILWAY_PUBLIC_DOMAIN ? [process.env.RAILWAY_PUBLIC_DOMAIN] : [])],
      port: 5173,
      proxy: {
        "/api": {
          target,
          changeOrigin: true,
          ws: true,
        },
      },
    },
    build: { target: "esnext" },
  };
});

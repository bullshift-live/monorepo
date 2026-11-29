import { spawnSync } from "node:child_process"

// WebKitGTK scales the simulator canvas with Xft DPI, but the simulator
// allocates a fixed 576 × 288 viewport. Normalize only this child process.
if (process.platform === "linux" && process.env.GDK_DPI_SCALE === undefined) {
  const { stdout } = spawnSync("xrdb", ["-query"], { encoding: "utf8", timeout: 1500 })
  const dpi = Number(stdout?.match(/^Xft\.dpi:\s*([\d.]+)\s*$/m)?.[1])
  if (Number.isFinite(dpi) && dpi > 0) process.env.GDK_DPI_SCALE = String(96 / dpi)
}

const target = process.argv.slice(2).find(arg => /^https?:\/\//.test(arg))
if (!target) {
  process.argv.splice(2, 0, "http://127.0.0.1:5173/?simulator=1")
}
// Keep Linux WebKit's loopback traffic local even with a desktop proxy enabled.
const host = new URL(target ?? process.argv[2]).hostname
if (process.platform === "linux" && ["127.0.0.1", "localhost", "[::1]"].includes(host)) {
  process.env.GIO_USE_PROXY_RESOLVER = "dummy"
  for (const name of ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"]) {
    delete process.env[name]
    delete process.env[name.toLowerCase()]
  }
}
await import("@evenrealities/evenhub-simulator/bin/index.js")

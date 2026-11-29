import type { Plugin, ViteDevServer, PreviewServer } from "vite"
import type { ChildProcess } from "node:child_process"
import { spawn } from "node:child_process"

// Only an explicitly configured loopback simulator may start a PulseAudio capture.
export function simulatorMicrophone(source: string): Plugin {
  function install(server: ViteDevServer | PreviewServer) {
    const listener = server.httpServer
    let active: ChildProcess | undefined
    let activeId: string | undefined
    let expiry: ReturnType<typeof setTimeout> | undefined
    function stop() {
      clearTimeout(expiry)
      active?.kill()
      active = undefined
      activeId = undefined
    }
    function renew() {
      clearTimeout(expiry)
      expiry = setTimeout(stop, 15000)
      expiry.unref()
    }
    listener?.on("close", stop)
    server.middlewares.use("/__simulator/microphone", (req, res) => {
      const address = listener?.address()
      const host = typeof address === "object" && address && `127.0.0.1:${address.port}`
      if (!host || !address || typeof address === "string" || address.address !== "127.0.0.1" || req.headers.host !== host ||
          req.headers.origin !== "http://" + host || req.method !== "POST" ||
          req.headers["x-simulator-capture"] !== "1") {
        res.writeHead(403).end()
        return
      }
      const id = req.headers["x-capture-id"]
      if (typeof id !== "string" || !/^[a-f0-9-]{36}$/i.test(id)) { res.writeHead(400).end(); return }
      if (req.url === "/stop") {
        if (id === activeId) stop()
        res.writeHead(204).end()
        return
      }
      if (req.url === "/keepalive") {
        if (id !== activeId) { res.writeHead(410).end(); return }
        renew()
        res.writeHead(204).end()
        return
      }
      if (req.url !== "/") { res.writeHead(404).end(); return }
      // This loopback simulator owns one microphone. A fresh start also releases an abandoned stream.
      stop()
      const input = spawn("parec", ["--raw", "--device=" + source, "--format=s16le", "--rate=16000",
        "--channels=1", "--latency-msec=40", "--process-time-msec=20", "--client-name=Bullshift simulator"], {
        stdio: ["ignore", "pipe", "ignore"],
      })
      active = input
      activeId = id
      renew()
      res.on("close", () => input.kill())
      input.on("error", () => { if (!res.headersSent) res.writeHead(503); res.end() })
      input.on("close", () => {
        if (active === input) stop()
        if (!res.headersSent) res.writeHead(503)
        res.end()
      })
      res.setHeader("Cache-Control", "no-store")
      res.setHeader("Content-Type", "application/octet-stream")
      input.stdout.pipe(res, { end: false })
    })
  }
  return { name: "simulator-microphone", configureServer: install, configurePreviewServer: install }
}

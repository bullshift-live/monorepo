import { createContext, useContext, useEffect, useEffectEvent, useMemo } from "react"
import { readEvents } from "../../platform/backend/sse"
import { apiPath } from "../../platform/backend/url"
import type { WorkspaceScope } from "./workspace-scopes"

type Notify = (scopes: ReadonlySet<string>) => void

function createEvents() {
  const listeners = new Set<Notify>()
  return {
    emit(scopes: string[]) {
      const changed = new Set(scopes)
      for (const notify of listeners) notify(changed)
    },
    subscribe(notify: Notify) {
      listeners.add(notify)
      return () => { listeners.delete(notify) }
    },
  }
}

const fallback = createEvents()
export const WorkspaceEventsContext = createContext(fallback)

export function useWorkspaceEvents() {
  return useContext(WorkspaceEventsContext)
}

export function useWorkspaceRefresh(scopes: readonly WorkspaceScope[], refresh: () => void) {
  const events = useWorkspaceEvents()
  const notify = useEffectEvent((changed: ReadonlySet<string>) => {
    if (changed.has("all") || scopes.some(scope => changed.has(scope))) refresh()
  })
  useEffect(() => events.subscribe(changed => notify(changed)), [events])
}

export function useWorkspaceStream(token: string, enabled: boolean) {
  const events = useMemo(() => createEvents(), [])
  useEffect(() => {
    if (!enabled) return
    const lifetime = new AbortController()
    let connection: AbortController | undefined
    let retry: ReturnType<typeof setTimeout> | undefined
    let wait = 1000
    let connected = false
    let lastResume = -Infinity
    async function connect() {
      if (lifetime.signal.aborted || connection) return
      clearTimeout(retry)
      const controller = new AbortController()
      connection = controller
      let watchdog: ReturnType<typeof setTimeout> | undefined
      const resetWatchdog = () => {
        clearTimeout(watchdog)
        watchdog = setTimeout(() => controller.abort(), 45_000)
      }
      resetWatchdog()
      try {
        const response = await fetch(apiPath("/api/workspace/events"), {
          headers: { Authorization: "Bearer " + token, Accept: "text/event-stream" },
          signal: controller.signal, cache: "no-store",
        })
        if (!response.ok || !response.body) throw new Error("Workspace stream unavailable")
        await readEvents<{ scopes?: string[] }>(response.body, ["workspace", "heartbeat", "session-ended"], payload => {
          if (controller.signal.aborted || lifetime.signal.aborted) return
          resetWatchdog()
          connected = true
          wait = 1000
          if (Array.isArray(payload.scopes)) events.emit(payload.scopes)
        })
      } catch {
        // Browsers without streaming and temporary network failures use the same resume path.
      } finally {
        clearTimeout(watchdog)
        connected = false
        connection = undefined
        if (!lifetime.signal.aborted) {
          retry = setTimeout(() => void connect(), wait + Math.random() * wait / 4)
          wait = Math.min(wait * 2, 30_000)
        }
      }
    }
    function resume() {
      if (document.hidden) return
      const now = performance.now()
      if (now - lastResume >= 400) {
        lastResume = now
        events.emit(["all"])
      }
      if (!connected) void connect()
    }
    const restore = (event: PageTransitionEvent) => { if (event.persisted) resume() }
    document.addEventListener("visibilitychange", resume)
    window.addEventListener("focus", resume)
    window.addEventListener("pageshow", restore)
    window.addEventListener("online", resume)
    const fallbackTimer = setInterval(() => { if (!connected && !document.hidden) events.emit(["all"]) }, 30_000)
    void connect()
    return () => {
      lifetime.abort()
      connection?.abort()
      clearTimeout(retry)
      clearInterval(fallbackTimer)
      document.removeEventListener("visibilitychange", resume)
      window.removeEventListener("focus", resume)
      window.removeEventListener("pageshow", restore)
      window.removeEventListener("online", resume)
    }
  }, [enabled, events, token])
  return events
}

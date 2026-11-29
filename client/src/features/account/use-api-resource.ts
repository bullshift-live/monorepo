import { displayError } from "../../platform/display-error.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { useAccount } from "./context"
import { ApiError } from "./request"
import { useWorkspaceEvents } from "./workspace-events"
import { resourceScopes } from "./workspace-scopes"

export function errorMessage(error: unknown) {
  return displayError(error, "Request failed. Please try again.")
}

export function useApiResource<T>(path: string | undefined, pending?: (value: T) => boolean, refreshMs?: number) {
  const { api } = useAccount()
  const events = useWorkspaceEvents()
  const [value, setValue] = useState<T>()
  const [error, setError] = useState("")
  const [version, setVersion] = useState(0)
  const [settled, setSettled] = useState<{ path: string; version: number }>()
  const activeRead = useRef<AbortController | undefined>(undefined)
  const commit = useCallback((update: (current: T) => T) => {
    activeRead.current?.abort()
    setValue(current => current === undefined ? current : update(current))
    setVersion(previous => previous + 1)
  }, [])
  const reload = useCallback(() => setVersion(previous => previous + 1), [])

  useEffect(() => {
    if (!path) return
    const endpoint = path
    const controller = new AbortController()
    activeRead.current = controller
    let timer: ReturnType<typeof setTimeout>
    let reading = false
    let queued = false
    const scopes = resourceScopes(endpoint)
    const unsubscribe = scopes.length ? events.subscribe(changed => {
      if (!changed.has("all") && !scopes.some(scope => changed.has(scope))) return
      clearTimeout(timer)
      if (reading) queued = true
      else void read(true)
    }) : undefined
    function scheduleRefresh() {
      if (refreshMs) timer = setTimeout(() => {
        if (document.hidden) scheduleRefresh()
        else void read()
      }, refreshMs)
    }
    async function read(background = false) {
      reading = true
      try {
        const data = await api<T>(endpoint, { signal: controller.signal })
        if (controller.signal.aborted) return
        setError("")
        setValue(data)
        if (pending?.(data)) timer = setTimeout(() => void read(), 1500)
        else scheduleRefresh()
      } catch (cause) {
        if (!controller.signal.aborted) {
          if (!background || (cause instanceof ApiError && [401, 403, 404, 410].includes(cause.status))) {
            setError(errorMessage(cause))
            if (background) setValue(undefined)
          }
          scheduleRefresh()
        }
      } finally {
        reading = false
        if (!controller.signal.aborted) {
          setSettled(previous => previous?.path === endpoint && previous.version === version ? previous : { path: endpoint, version })
          if (queued) {
            queued = false
            clearTimeout(timer)
            void read(true)
          }
        }
      }
    }
    void read()
    return () => { unsubscribe?.(); controller.abort(); clearTimeout(timer) }
  }, [api, events, path, pending, refreshMs, version])
  return { value, error, reload, commit, loading: Boolean(path && (settled?.path !== path || settled.version !== version)) }
}

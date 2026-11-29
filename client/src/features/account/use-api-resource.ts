import { displayError } from "../../platform/display-error.ts"
import { useCallback, useEffect, useRef, useState } from "react"
import { useAccount } from "./context"

export function errorMessage(error: unknown) {
  return displayError(error, "Request failed. Please try again.")
}

export function useApiResource<T>(path: string | undefined, pending?: (value: T) => boolean, refreshMs?: number) {
  const { api } = useAccount()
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
    function scheduleRefresh() {
      if (refreshMs) timer = setTimeout(() => {
        if (document.hidden) scheduleRefresh()
        else void read()
      }, refreshMs)
    }
    async function read() {
      try {
        const data = await api<T>(endpoint, { signal: controller.signal })
        if (controller.signal.aborted) return
        setError("")
        setValue(data)
        if (pending?.(data)) timer = setTimeout(() => void read(), 1500)
        else scheduleRefresh()
      } catch (cause) {
        if (!controller.signal.aborted) {
          setError(errorMessage(cause))
          scheduleRefresh()
        }
      } finally {
        if (!controller.signal.aborted) setSettled(previous =>
          previous?.path === endpoint && previous.version === version ? previous : { path: endpoint, version })
      }
    }
    void read()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [api, path, pending, refreshMs, version])
  return { value, error, reload, commit, loading: Boolean(path && (settled?.path !== path || settled.version !== version)) }
}

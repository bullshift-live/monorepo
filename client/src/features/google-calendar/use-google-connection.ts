import { useAuthorizationPopup } from "../../platform/use-authorization-popup"
import { useEffect, useState, type MouseEvent } from "react"
import { ApiError } from "../account/request"
import { useAccount } from "../account/context"
import { errorMessage } from "../account/use-api-resource"

type Flow = { companion?: boolean; authorization_url: string; poll_token: string; expires_at: string; poll_interval_ms: number }
export type GoogleService = "calendar" | "drive" | "gmail"
type Pending = Flow & { service: GoogleService }
type Result = { status: "connected" | "authorized" | "pending" | "error" | "delivered"; message?: string }

export function useGoogleConnection(onComplete: () => void) {
  const { start: startPopup, close, reopen: reopenPopup } = useAuthorizationPopup()
  const { account, api } = useAccount()
  const key = "workspace.google.pending." + account.id
  const [flow, setFlow] = useState<Pending | undefined>(() => {
    try {
      const pending = JSON.parse(sessionStorage.getItem(key) || "null") as Pending | null
      if (pending && Date.parse(pending.expires_at) > Date.now() && new URL(pending.authorization_url).origin === "https://accounts.google.com") {
        const scope = new URL(pending.authorization_url).searchParams.get("scope") || ""
        return { ...pending, service: pending.service ?? (scope.includes("/auth/calendar.") ? "calendar" : "drive") }
      }
    } catch { /* A new authorization can always be started. */ }
  })
  useEffect(() => {
    try {
      if (flow) sessionStorage.setItem(key, JSON.stringify(flow))
      else sessionStorage.removeItem(key)
    } catch { /* Authorization also works in memory. */ }
  }, [key, flow])
  const [error, setError] = useState("")
  const [service, setService] = useState<GoogleService>(flow?.service ?? "calendar")
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!flow) return
    const current = flow
    if (current.companion) {
      const timer = window.setTimeout(() => {
        setError("Google authorization expired.")
        setFlow(undefined)
      }, Math.max(0, Date.parse(current.expires_at) - Date.now()))
      return () => window.clearTimeout(timer)
    }
    const controller = new AbortController()
    let timer = window.setTimeout(() => void poll(), current.poll_interval_ms)
    async function poll() {
      try {
        if (Date.now() >= Date.parse(current.expires_at)) throw new Error("Google authorization expired.")
        const result = await api<Result>("/api/auth/google/result", { method: "POST",
          signal: controller.signal, body: JSON.stringify({ poll_token: current.poll_token }) })
        if (controller.signal.aborted) return
        setError("")
        if (result.status === "pending") timer = window.setTimeout(() => void poll(), current.poll_interval_ms)
        else if (result.status === "connected" || result.status === "authorized" || result.status === "delivered") {
          setFlow(undefined)
          close()
          onComplete()
        } else throw new Error(result.message || "Google authorization failed.")
      } catch (cause) {
        if (controller.signal.aborted) return
        setError(errorMessage(cause))
        if ((cause instanceof TypeError || (cause instanceof ApiError && cause.status >= 500)) &&
          Date.now() < Date.parse(current.expires_at)) {
          timer = window.setTimeout(() => void poll(), Math.max(3000, current.poll_interval_ms))
        } else { close(); setFlow(undefined) }
      }
    }
    return () => { controller.abort(); clearTimeout(timer) }
  }, [api, flow, onComplete, close])

  async function start(service: GoogleService, { companion = false, chooseAccount = false }: { companion?: boolean; chooseAccount?: boolean } = {}) {
    const path = service === "gmail" ? "/api/integrations/google/gmail/start" : service === "calendar" ? "/api/integrations/google-calendar/connect" : "/api/auth/google/link"
    const body = companion || chooseAccount ? JSON.stringify({ ...(companion && { companion }), ...(chooseAccount && { choose_account: true }) }) : undefined
    setService(service)
    setBusy(true)
    setError("")
    try {
      if (companion) {
        const pending = await api<Flow>(path, { method: "POST", body })
        if (new URL(pending.authorization_url).origin !== "https://accounts.google.com") throw new Error("Google authorization failed.")
        setFlow({ ...pending, service, companion: true })
        return
      }
      const pending = await startPopup(() => api<Flow>(path, { method: "POST", body }),
        value => sessionStorage.setItem(key, JSON.stringify({ ...value, service })))
      setFlow({ ...pending, service })
    }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  async function confirm(receipt: string) {
    if (!flow?.companion || busy) return
    setBusy(true)
    setError("")
    try {
      const result = await api<Result>("/api/integrations/google/gmail/companion-result", { method: "POST",
        body: JSON.stringify({ poll_token: flow.poll_token, receipt: receipt.trim() }) })
      if (result.status !== "connected" && result.status !== "authorized" && result.status !== "delivered") throw new Error(result.message || "Complete sign-in in the Google window.")
      setFlow(undefined)
      onComplete()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  function reopen(event: MouseEvent<HTMLAnchorElement>) {
    reopenPopup(event, cause => setError(errorMessage(cause)))
  }
  return { start, confirm, flow, busy, error, service, reopen, cancel: () => { close(); setFlow(undefined); setError("") } }
}

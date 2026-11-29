import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useTranslation } from "react-i18next"
import { displayError } from "../../platform/display-error.ts"
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { AccountContext, type Account, type Preferences, type Session } from "./context"
import { Navigate, useLocation } from "react-router-dom"
import { AuthPage } from "../../pages/AuthPage/AuthPage"
import { requiresSystemBrowser } from "../../platform/workspace-browser"
import { useGlasses } from "../../platform/even-hub/context"
import { LoginPage } from "./LoginPage"
import { ApiError, request } from "./request"

import { useWorkspaceStream, WorkspaceEventsContext } from "./workspace-events"
import { onAccountChange, persistToken, storedToken } from "./session-storage"

function WebSignInRedirect() {
  useEffect(() => {
    window.location.replace("/auth")
  }, [])
  return null
}

export function AccountProvider({ children }: { children: ReactNode }) {
  const { t } = useTranslation()
  const route = useLocation()
  const glasses = useGlasses()
  const [token, setToken] = useState(storedToken)
  const activeToken = useRef(token)
  const [account, setAccount] = useState<Account | null>(null)
  const [error, setError] = useState("")
  const [attempt, setAttempt] = useState(0)
  const clear = useCallback(() => {
    activeToken.current = ""
    persistToken("")
    setToken("")
    setAccount(null)
    setError("")
  }, [])

  useEffect(() => onAccountChange(() => {
    const next = storedToken()
    if (activeToken.current === next) return
    activeToken.current = next
    setToken(next)
    setAccount(null)
    setError("")
  }), [])

  const api = useCallback(async <T,>(path: string, init?: RequestInit) => {
    try { return await request<T>(path, init, token) }
    catch (err) {
      if (err instanceof ApiError && err.status === 401 && activeToken.current === token) {
        // A revoked provider grant can also produce 401 while the workspace session is valid.
        try { await request<Account>("/api/me", {}, token) }
        catch (check) { if (check instanceof ApiError && check.status === 401 && activeToken.current === token) clear() }
      }
      throw err
    }
  }, [clear, token])

  useEffect(() => {
    if (!token || account) return
    const controller = new AbortController()
    void request<Account>("/api/me", { signal: controller.signal }, token).then(value => {
      if (!controller.signal.aborted) setAccount(value)
    }).catch((err: unknown) => {
      if (controller.signal.aborted) return
      if (err instanceof ApiError && err.status === 401) clear()
      else setError(displayError(err, "Could not load account"))
    })
    return () => controller.abort()
  }, [token, account, attempt, clear])

  const events = useWorkspaceStream(token, Boolean(account && token))
  const preferenceWrite = useRef(0)
  useEffect(() => {
    if (!token) return
    let read: AbortController | undefined
    const unsubscribe = events.subscribe(changed => {
      if (!changed.has("account") && !changed.has("all")) return
      read?.abort()
      const controller = new AbortController()
      read = controller
      const version = preferenceWrite.current
      void api<Account>("/api/me", { signal: controller.signal }).then(value => {
        if (!controller.signal.aborted && activeToken.current === token && version === preferenceWrite.current) {
          setAccount(current => current?.id === value.id ? value : current)
        }
      }).catch(() => {})
    })
    return () => { unsubscribe(); read?.abort() }
  }, [events, api, token])

  const signedIn = useCallback((session: Session) => {
    activeToken.current = session.access_token
    persistToken(session.access_token)
    setAccount(session.user)
    setToken(session.access_token)
    setError("")
  }, [])

  const companion = requiresSystemBrowser(Boolean(glasses))
  const codeRoute = route.pathname === "/app/auth"
  if (!companion && (codeRoute || /^\/app\/auth\/?$/.test(window.location.pathname))) return <WebSignInRedirect />
  if (!token) {
    if (companion) {
      return codeRoute ? <AuthPage signedIn={signedIn} /> : <Navigate to="/app/auth" replace />
    }
    return <LoginPage signedIn={signedIn} />
  }
  if (!account) return <Page>{error ? <p role="alert">{error}</p> : <LoadingStatus>{t("Loading your account…")}</LoadingStatus>}
    {error && <div className={ui.actions}>
      <button className={ui.button} onClick={() => { setError(""); setAttempt(value => value + 1) }}>{t("Retry")}</button>
      <button className={ui.button} onClick={clear}>{t("Return to sign in")}</button>
    </div>}
  </Page>

  async function savePreferences(value: Partial<Preferences>) {
    const preferences = await api<Preferences>("/api/me/preferences", { method: "PATCH", body: JSON.stringify(value) })
    ++preferenceWrite.current
    if (activeToken.current === token) setAccount(current => current ? { ...current, preferences } : current)
  }
  async function logout() {
    clear()
    await api("/api/auth/logout", { method: "POST", keepalive: true })
  }
  return <AccountContext.Provider value={{ token, account, preferences: account.preferences, api, savePreferences, logout }}>
    <WorkspaceEventsContext.Provider value={events}>{children}</WorkspaceEventsContext.Provider>
  </AccountContext.Provider>
}

import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { SystemBrowserAddress } from "../../components/SystemBrowserLink"
import { CompanionGoogleLink } from "./CompanionGoogleLink"
import { useAuthorizationPopup } from "../../platform/use-authorization-popup"
import { requiresSystemBrowser } from "../../platform/workspace-browser"
import { useTranslation } from "react-i18next"
import { displayError } from "../../platform/display-error.ts"
import { useEffect, useState } from "react"
import { useGlasses } from "../../platform/even-hub/context"
import hero from "./sign-in.jpg"
import { GoogleMark } from "./GoogleMark"
import ui from "../../components/WorkspaceUI/ui.module.css"
import type { Session } from "./context"
import { request } from "./request"
import styles from "./LoginPage.module.css"

export type GoogleFlow = { companion?: boolean; authorization_url: string; poll_token: string; expires_at: string; poll_interval_ms: number }
type GoogleResult = ({ status: "authorized" } & Session) | { status: "pending" | "error" | "delivered"; message?: string }

const pendingLogin = "workspace.google.login"
function restoredLogin(): GoogleFlow | null {
  try {
    const flow = JSON.parse(sessionStorage.getItem(pendingLogin) || "null") as GoogleFlow | null
    if (flow && Date.parse(flow.expires_at) > Date.now() && new URL(flow.authorization_url).origin === "https://accounts.google.com") return flow
  } catch { /* Start a new login when storage is unavailable. */ }
  return null
}

function savePendingLogin(flow: GoogleFlow) {
  sessionStorage.setItem(pendingLogin, JSON.stringify(flow))
}

function clearPendingLogin() {
  try { sessionStorage.removeItem(pendingLogin) } catch { /* Storage can be disabled. */ }
}

function telegramInitData() {
  const host = window as Window & { Telegram?: { WebApp?: { initData?: string } } }
  return host.Telegram?.WebApp?.initData || new URLSearchParams(window.location.hash.slice(1)).get("tgWebAppData") || ""
}

export function LoginPage({ signedIn }: { signedIn: (session: Session) => void }) {
  const { t } = useTranslation()
  const glasses = useGlasses()
  useEffect(() => {
    void glasses?.updateText(t("Bullshift\n\nSign in on your phone")).catch(() => {})
  }, [glasses, t])
  const { start: startPopup, close: closePopup, reopen } = useAuthorizationPopup()
  const [initData] = useState(telegramInitData)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const embedded = requiresSystemBrowser(Boolean(glasses))
  const browserHandoff = !embedded && location.pathname === "/" && new URLSearchParams(location.search).get("handoff") === "1"
  const [retryGoogle, setRetryGoogle] = useState(false)
  const [flow, setFlow] = useState(restoredLogin)

  useEffect(() => {
    if (!flow) return
    const controller = new AbortController()
    let timer = window.setTimeout(() => void poll(), flow.companion ? Math.max(0, Date.parse(flow.expires_at) - Date.now()) : flow.poll_interval_ms)
    async function poll() {
      if (!flow) return
      try {
        if (Date.parse(flow.expires_at) <= Date.now()) throw new Error("Google sign-in expired. Please try again.")
        const result = await request<GoogleResult>("/api/auth/google/result", {
          method: "POST", body: JSON.stringify({ poll_token: flow.poll_token }), signal: controller.signal,
        })
        if (controller.signal.aborted) return
        if (result.status === "authorized") {
          clearPendingLogin()
          signedIn(result)
        }
        else if (result.status === "pending") timer = window.setTimeout(() => void poll(), flow.poll_interval_ms)
        else throw new Error(displayError(result.message, "Please start Google sign-in again."))
      } catch (err) {
        if (!controller.signal.aborted) {
          clearPendingLogin()
          closePopup()
          setError(displayError(err, "Google sign-in failed"))
          setRetryGoogle(true)
          setFlow(null)
        }
      }
    }
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [flow, signedIn, closePopup])

  async function run(action: () => Promise<void>) {
    setBusy(true)
    setError("")
    try { await action() }
    catch (err) { setError(displayError(err, "Sign-in failed")) }
    finally { setBusy(false) }
  }

  async function confirmGoogle(receipt: FormDataEntryValue | null) {
    if (!flow?.companion) throw new Error("Open the Google sign-in request in this companion first.")
    const result = await request<GoogleResult>("/api/auth/google/result", {
      method: "POST", body: JSON.stringify({ poll_token: flow.poll_token, receipt }),
    })
    if (result.status !== "authorized") throw new Error("Complete sign-in in the Google window.")
    clearPendingLogin()
    signedIn(result)
  }

  async function claimCode(code: string) {
    const session = await request<Session>("/api/auth/browser-handoff/claim", { method: "POST", body: JSON.stringify({ code }) })
    clearPendingLogin()
    const destination = new URL(location.href)
    destination.searchParams.delete("handoff")
    history.replaceState(history.state, "", destination)
    signedIn(session)
  }

  function cancelGoogle() {
    clearPendingLogin()
    closePopup()
    setFlow(null)
    setRetryGoogle(true)
    setError("Google sign-in was cancelled. You can try again when you are ready.")
  }

  const heading = error ? "Sign-in was not finished" : flow ? "Continue in Google" : embedded ? "Sign in to set up your memory" : "Sign in"
  return <main className={embedded ? styles.companion : styles.page}>
    {embedded ? <p className={styles.companionBrand}>Bullshift</p> : <aside className={styles.hero}>
      <img src={hero} alt="" />
      <span className={styles.brand}>Bullshift</span>
      <p className={styles.headline}>{t("Know who you are")} <span>{t("negotiating with")}</span>.</p>
    </aside>}
    <div className={styles.panel}><div className={styles.content}>
      <header className={styles.intro}>
        <h1>{t(heading)}</h1>
        {error ? <p className={styles.alert} role="alert">{t(error)}</p> :
          <p>{t(flow ? "Complete sign-in in the Google window." : embedded
            ? "Connect the services your glasses can use. Your meetings, people and reports are available in the web workspace."
            : "One Google account for the web workspace and the Even app. New here? The same button creates your account.")}</p>}
      </header>
      {flow ? <div className={styles.actions}>
        {!flow.companion && <LoadingStatus>{t("Waiting for authorization…")}</LoadingStatus>}
        <a className={styles.google} onClick={event => {
          if (embedded) return
          reopen(event, cause => setError(displayError(cause, "Google sign-in failed")), () => savePendingLogin(flow))
        }} href={flow.authorization_url} target="_blank" rel="noreferrer"><GoogleMark />{t("Open Google sign-in")}</a>
        {embedded && <SystemBrowserAddress href={flow.authorization_url} />}
        {flow.companion && <form className={ui.stack} onSubmit={event => {
          event.preventDefault()
          const receipt = new FormData(event.currentTarget).get("receipt")
          void run(() => confirmGoogle(receipt))
        }}>
          <label className={ui.field}>{t("Confirmation code from the Google sign-in window")}
            <input className={ui.control} name="receipt" required maxLength={20} autoComplete="one-time-code" />
          </label>
          <button className={ui.button} disabled={busy}>{t("Sign in")}</button>
        </form>}
        <button className={ui.button} disabled={busy} onClick={cancelGoogle}>{t("Cancel")}</button>
      </div> : <div className={styles.actions}>
        {embedded ? <CompanionGoogleLink onOpen={next => {
          savePendingLogin(next)
          setError("")
          setFlow(next)
        }} /> : <button className={styles.google} disabled={busy} onClick={() => void run(async () => {
          setRetryGoogle(true)
          setFlow(await startPopup(() => request<GoogleFlow>("/api/auth/google/start", { method: "POST" }),
            savePendingLogin))
        })}>{busy && retryGoogle ? <LoadingStatus inline>{t("Starting authorization…")}</LoadingStatus> : <><GoogleMark />{t(retryGoogle && error ? "Try again with Google" : "Continue with Google")}</>}</button>}
        <p className={styles.hint}>{t("Choose your Google account in the sign-in window.")}</p>
        {initData && <button className={ui.button} disabled={busy} onClick={() => void run(async () => {
          setRetryGoogle(false)
          signedIn(await request<Session>("/api/auth/telegram", { method: "POST", body: JSON.stringify({ init_data: initData }) }))
        })}>{t("Continue with Telegram")}</button>}
      </div>}
      {!embedded && <section className={styles.privacy}>
        <h2>{t("What Google sign-in gives us")}</h2>
        <p>{t("Your name and email. Calendar and Drive access are requested separately when you connect them.")}</p>
      </section>}
      {!flow && browserHandoff && <form className={ui.stack} onSubmit={event => {
        event.preventDefault()
        const code = new FormData(event.currentTarget).get("code")
        if (typeof code === "string") void run(() => claimCode(code.trim()))
      }}>
        <label className={ui.field}>{t("One-time sign-in code")}
          <input className={ui.control} name="code" required autoComplete="one-time-code" />
        </label>
        <button className={ui.button} disabled={busy}>{t("Sign in")}</button>
      </form>}
    </div></div>
  </main>
}

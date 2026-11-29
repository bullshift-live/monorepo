import { useEffect, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import type { Session } from "../../features/account/context"
import { ApiError, ApiNetworkError, request } from "../../features/account/request"
import { useGlasses } from "../../platform/even-hub/context"
import styles from "./AuthPage.module.css"

export function AuthPage({ signedIn }: { signedIn: (session: Session) => void }) {
  const { t } = useTranslation()
  const glasses = useGlasses()
  useEffect(() => {
    void glasses?.updateText(t("Bullshift\n\nSign in on your phone")).catch(() => {})
  }, [glasses, t])
  const [code, setCode] = useState("")
  const [error, setError] = useState<"invalid" | "network" | "request">()
  const [busy, setBusy] = useState(false)
  const ready = code.length === 14 && !busy
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!ready) return
    setBusy(true)
    setError(undefined)
    try {
      const session = await request<Session>("/api/auth/browser-handoff/claim", { method: "POST", body: JSON.stringify({ code }) })
      signedIn(session)
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 401
        ? "invalid" : cause instanceof ApiNetworkError ? "network" : "request")
    } finally { setBusy(false) }
  }
  const rejected = error === "invalid"
  const help = rejected ? "This code is invalid or has expired. Get a new one in Settings and enter it again."
    : error === "network" ? "Could not reach Bullshift. Check your connection and try again."
    : error ? "Could not sign in. Please try again." : "12 letters and digits. A code works for 2 minutes."
  return <main className={styles.page}>
    <p className={styles.brand}>Bullshift</p>
    <header className={styles.intro}><h1>{t("Enter your sign-in code")}</h1>
      <p>{t("You get it in the web cabinet, in Settings.")}</p></header>
    <form className={styles.form} onSubmit={event => void submit(event)}>
      <div className={styles.field}><label htmlFor="sign-in-code">{t("Sign-in code")}</label>
        <input id="sign-in-code" type="text" placeholder="XXXX-XXXX-XXXX" value={code} disabled={busy}
          autoCapitalize="characters" autoComplete="one-time-code" spellCheck={false}
          aria-invalid={rejected} aria-describedby="code-help" onChange={event => {
            const raw = event.target.value.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 12)
            setCode(raw.match(/.{1,4}/g)?.join("-") ?? "")
            setError(undefined)
          }} />
        <p id="code-help" role={error ? "alert" : undefined}>{t(help)}</p>
      </div>
      <button disabled={!ready || rejected}>{t(busy ? "Signing in…" : "Sign in")}</button>
    </form>
    <aside className={styles.help}><h2>{t("No code yet?")}</h2>
      <p>{t("Open the Settings page on {{site}} to get your sign-in code.", { site: "bullshift.live" })}</p></aside>
  </main>
}

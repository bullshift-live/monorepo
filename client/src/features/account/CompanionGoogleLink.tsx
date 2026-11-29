import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { displayError } from "../../platform/display-error"
import { GoogleMark } from "./GoogleMark"
import type { GoogleFlow } from "./LoginPage"
import styles from "./LoginPage.module.css"
import { request } from "./request"

export function CompanionGoogleLink({ onOpen }: { onOpen: (flow: GoogleFlow) => void }) {
  const { t } = useTranslation()
  const [attempt, setAttempt] = useState(0)
  const [ready, setReady] = useState<GoogleFlow | null>(null)
  const [error, setError] = useState("")

  useEffect(() => {
    const controller = new AbortController()
    async function prepare() {
      try {
        const flow = await request<GoogleFlow>("/api/auth/google/start", { method: "POST", body: JSON.stringify({ companion: true }), signal: controller.signal })
        if (new URL(flow.authorization_url).origin !== "https://accounts.google.com"
          || !(Date.parse(flow.expires_at) > Date.now())) throw new Error("Google sign-in failed")
        if (!controller.signal.aborted) setReady({ ...flow, companion: true })
      } catch (cause) {
        if (!controller.signal.aborted) setError(displayError(cause, "Google sign-in failed"))
      }
    }
    void prepare()
    return () => controller.abort()
  }, [attempt])

  function refresh() {
    setReady(null)
    setError("")
    setAttempt(value => value + 1)
  }

  // A real anchor lets the companion handle navigation during the user's tap.
  if (ready) return <a className={styles.google} href={ready.authorization_url} target="_blank" rel="noreferrer"
    onClick={event => {
      if (Date.parse(ready.expires_at) <= Date.now()) {
        event.preventDefault()
        refresh()
      } else {
        onOpen(ready)
      }
    }}><GoogleMark />{t("Continue with Google in browser")}</a>

  return <>
    {error && <p className={styles.alert} role="alert">{t(error)}</p>}
    <button className={styles.google} disabled={!error} onClick={refresh}>
      {error ? <><GoogleMark />{t("Try again with Google")}</> : <LoadingStatus inline>{t("Starting authorization…")}</LoadingStatus>}
    </button>
  </>
}

import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import styles from "../../components/QrDialog.module.css"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "./context"
import { errorMessage } from "./use-api-resource"

type Handoff = { code: string; expires_at: string }

export function SignInCodeDialog({ close }: { close: () => void }) {
  const { api } = useAccount()
  const { t } = useTranslation()
  const dialog = useRef<HTMLDialogElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [handoff, setHandoff] = useState<Handoff>()
  const [seconds, setSeconds] = useState(0)
  const [copyState, setCopyState] = useState<"idle" | "copied" | "failed">("idle")
  const [error, setError] = useState("")
  useEffect(() => {
    const element = dialog.current!
    const trigger = document.activeElement
    element.showModal()
    return () => {
      element.close()
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus()
    }
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    let expiry: ReturnType<typeof setInterval>
    let deadline = 0
    function tick() {
      if (!deadline) return
      const remaining = Math.max(0, Math.ceil((deadline - Date.now()) / 1000))
      setSeconds(remaining)
      if (remaining === 0) {
        clearInterval(expiry)
        setHandoff(undefined)
        setError("This code has expired.")
      }
    }
    document.addEventListener("visibilitychange", tick)
    const start = setTimeout(async () => {
      try {
        const result = await api<Handoff>("/api/auth/browser-handoff", { method: "POST", signal: controller.signal })
        if (controller.signal.aborted) return
        setHandoff(result)
        setCopyState("idle")
        deadline = Date.parse(result.expires_at)
        expiry = setInterval(tick, 1000)
        tick()
      } catch (cause) {
        if (!controller.signal.aborted) setError(errorMessage(cause))
      }
    }, 0)
    return () => {
      controller.abort()
      clearTimeout(start)
      clearInterval(expiry)
      document.removeEventListener("visibilitychange", tick)
    }
  }, [api, attempt])
  async function copyCode(value: Handoff) {
    if (Date.now() >= Date.parse(value.expires_at)) return
    try {
      await navigator.clipboard.writeText(value.code)
      setCopyState("copied")
    } catch {
      setCopyState("failed")
    }
  }
  const time = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0")
  return <dialog ref={dialog} onCancel={close} aria-labelledby="sign-in-code-title" className={styles.dialog}>
    <div className={ui.stack}>
      <header className={styles.header}><h2 id="sign-in-code-title">{t("Sign-in code")}</h2>
        <button type="button" className={ui.button} onClick={close} aria-label={t("Close")}>×</button></header>
      {handoff ? <>
        <div className={styles.copyRow}>
          <strong className={styles.handoffCode}>{handoff.code}</strong>
          <button type="button" className={ui.button} onClick={() => void copyCode(handoff)}>
            {t(copyState === "copied" ? "Copied" : "Copy code")}
          </button>
        </div>
        <p className={styles.remaining} role="timer">{t("Code expires in {{time}}", { time })}</p>
        {copyState === "failed" && <p role="alert">{t("Could not copy. Select the code and copy it manually.")}</p>}
      </> : error ? <>
        <p role="alert">{t(error)}</p>
        <button className={ui.button} onClick={() => { setError(""); setAttempt(value => value + 1) }}>{t("Get a sign-in code")}</button>
      </> : <LoadingStatus>{t("Loading…")}</LoadingStatus>}
    </div>
  </dialog>
}

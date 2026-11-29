import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useEffect, useRef, useState, type SubmitEvent } from "react"
import { QRCodeSVG } from "qrcode.react"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../account/context"
import styles from "../../components/QrDialog.module.css"
import { ApiError } from "../account/request"
import type { TelegramLabels } from "./telegram-locales"

type Pending = { status: "pending"; url: string; expires_at: number }
type Result = Pending | { status: "authorized" | "password_required" }
const path = "/api/integrations/telegram/qr"

export function TelegramQr({ labels, close, connected, usePhone }: {
  labels: TelegramLabels; close: () => void; usePhone: () => void; connected: () => void
}) {
  const { api } = useAccount()
  const dialog = useRef<HTMLDialogElement>(null)
  const [attempt, setAttempt] = useState(0)
  const [code, setCode] = useState<string>()
  const [passwordId, setPasswordId] = useState<string>()
  const [error, setError] = useState<"error" | "invalid" | "conflict" | "qrExpired">()
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController>(null)

  useEffect(() => {
    const element = dialog.current!
    element.showModal()
    return () => element.close()
  }, [])

  useEffect(() => {
    let id: string | undefined
    let expiry: ReturnType<typeof setTimeout>
    let timer: ReturnType<typeof setTimeout>
    const controller = new AbortController()
    active.current = controller
    const cancel = (challenge: string) => {
      void api(path + "/" + challenge, { method: "DELETE", keepalive: true }).catch(() => {})
    }
    function show(result: Pending) {
      clearTimeout(expiry)
      setCode(result.expires_at > Date.now() ? result.url : undefined)
      expiry = setTimeout(() => setCode(undefined), Math.max(0, result.expires_at - Date.now()))
    }
    async function poll() {
      try {
        const result = await api<Result>(path + "/" + id + "/poll", { method: "POST", signal: controller.signal })
        if (controller.signal.aborted) return
        if (result.status === "pending") {
          show(result)
          timer = setTimeout(() => void poll(), 300)
        } else if (result.status === "password_required") {
          setCode(undefined)
          setPasswordId(id)
        } else {
          id = undefined
          connected()
        }
      } catch (cause) {
        if (!controller.signal.aborted) {
          setCode(undefined)
          setError(cause instanceof ApiError && cause.status === 409 ? "qrExpired" : "error")
        }
      }
    }
    async function start() {
      try {
        // Obtain the ID even if the dialog closes while creation is in flight.
        const result = await api<Pending & { challenge_id: string }>(path, { method: "POST" })
        if (controller.signal.aborted) { cancel(result.challenge_id); return }
        id = result.challenge_id
        show(result)
        timer = setTimeout(() => void poll(), 300)
      } catch { if (!controller.signal.aborted) setError("error") }
    }
    timer = setTimeout(() => void start(), 0)
    return () => {
      controller.abort()
      clearTimeout(timer)
      clearTimeout(expiry)
      if (id) cancel(id)
    }
  }, [api, attempt, connected])

  async function verify(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const signal = active.current?.signal
    const password = new FormData(event.currentTarget).get("password")
    setBusy(true)
    setError(undefined)
    try {
      await api("/api/integrations/telegram/verify", {method: "POST", signal, body: JSON.stringify({challenge_id: passwordId, password})})
      if (!signal?.aborted) connected()
    } catch (cause) {
      if (!signal?.aborted) setError(cause instanceof ApiError && cause.status === 400 ? "invalid" : cause instanceof ApiError && cause.status === 409 ? "conflict" : "error")
    } finally { setBusy(false) }
  }

  return <dialog ref={dialog} aria-label={labels.qrSignIn} onCancel={close}
    className={styles.dialog}>
    <div className={ui.stack}>
      <header className={styles.header}><h2>{labels.qrSignIn}</h2>
        <button type="button" aria-label={labels.cancel} onClick={close}>×</button></header>
      {passwordId ? <form className={ui.stack} onSubmit={event => void verify(event)}>
        <label className={ui.field}>{labels.password}<input className={ui.control} name="password" type="password"
          autoComplete="current-password" maxLength={256} required /></label>
        <button className={ui.button} disabled={busy}>{busy ? <LoadingStatus inline>{labels.verifying}</LoadingStatus> : labels.finish}</button>
      </form> : <>
        <p>{labels.qrScan}</p>
        {code ? <QRCodeSVG value={code} marginSize={4} size={224} role="img" aria-label={labels.qrImage}
          className={styles.code} /> :
          !error && <LoadingStatus>{labels.preparingQr}</LoadingStatus>}
        {code && !error && <LoadingStatus>{labels.waitingQr}</LoadingStatus>}
      </>}
      {error && <div role="alert">{labels[error]} {error !== "invalid" && <button className={ui.button}
        onClick={() => { setCode(undefined); setPasswordId(undefined); setError(undefined); setAttempt(n => n + 1) }}>{labels.retry}</button>}</div>}
      <button className={ui.button} onClick={usePhone}>{labels.qrPhone}</button>
    </div>
  </dialog>
}

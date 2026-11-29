import type { NotificationSettings } from "../../pages/IntegrationsPage/notification-settings"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { ServiceScope } from "../../pages/IntegrationsPage/ServiceScope"
import { IntegrationRow } from "../../pages/IntegrationsPage/IntegrationRow"
import styles from "../../pages/IntegrationsPage/IntegrationsPage.module.css"
import { useCallback, useEffect, useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../account/context"
import { ApiError } from "../account/request"
import { useApiResource } from "../account/use-api-resource"
import { TelegramQr } from "./TelegramQr"
import { TelegramChats } from "./TelegramChats"
import { telegramLocales } from "./telegram-locales"

const path = "/api/integrations/telegram"
type State = { status: "connected" | "disconnected" | "reconnect_required" | "unavailable"; name: string | null; can_disconnect: boolean }
type Challenge = { challenge_id: string; delivery: string; password?: boolean }

export function TelegramIntegration({ settings }: { settings: NotificationSettings }) {
  const { account } = useAccount()
  return <AccountTelegram key={account.id} settings={settings} />
}

function AccountTelegram({ settings }: { settings: NotificationSettings }) {
  const { t, i18n } = useTranslation()
  const language = i18n.language.startsWith("ru") ? "ru" : "en"
  const labels = telegramLocales[language]
  const { api } = useAccount()
  const { value: state, error: readError, reload, loading } = useApiResource<State>(path)
  const [phone, setPhone] = useState(false)
  const [qr, setQr] = useState(false)
  const qrConnected = useCallback(() => { setQr(false); reload() }, [reload])
  const [challenge, setChallenge] = useState<Challenge>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<"error" | "invalid" | "conflict">()
  useEffect(() => {
    const visible = () => { if (document.visibilityState === "visible") reload() }
    window.addEventListener("focus", visible)
    document.addEventListener("visibilitychange", visible)
    return () => { window.removeEventListener("focus", visible); document.removeEventListener("visibilitychange", visible) }
  }, [reload])
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    setBusy(true)
    setError(undefined)
    try {
      if (challenge) {
        const { status } = await api<{ status: string }>(path + "/verify", { method: "POST", body: JSON.stringify({
          challenge_id: challenge.challenge_id, ...(challenge.password ? { password: data.get("password") } : { code: data.get("code") }),
        }) })
        if (status === "password_required") setChallenge({ ...challenge, password: true })
        else { setChallenge(undefined); setPhone(false); reload() }
      } else {
        setChallenge(await api<Challenge>(path + "/send-code", { method: "POST", body: JSON.stringify({ phone: data.get("phone") }) }))
      }
    } catch (cause) {
      setError(cause instanceof ApiError && cause.status === 409 ? "conflict" : cause instanceof ApiError && cause.status === 400 ? "invalid" : "error")
      reload()
    } finally { setBusy(false) }
  }
  async function disconnect() {
    if (!window.confirm(labels.confirm)) return
    setBusy(true)
    setError(undefined)
    try { await api(path, { method: "DELETE" }); setChallenge(undefined); reload() }
    catch { setError("error") }
    finally { setBusy(false) }
  }
  const status = state ? labels[challenge ? "pending" : state.status] : readError ? t("Unavailable") : labels.loading
  const tone = state?.status === "connected" ? "ready" : state?.status === "reconnect_required" ? "warning" : "neutral"
  return <IntegrationRow title={labels.title} mark="TG" status={status} tone={tone} initiallyOpen onToggle={open => { if (!open) setQr(false) }}
    description={state?.name || t("Messages from the chats you choose")}
    action={state?.can_disconnect && <button className={styles.danger} disabled={busy} onClick={() => void disconnect()}>{labels.disconnect}</button>}>
    <ServiceScope service="telegram" />
    {readError && <p role="alert">{labels.error} <button className={ui.button} onClick={reload}>{labels.retry}</button></p>}
    {state && ["disconnected", "reconnect_required"].includes(state.status) &&
      <>{!challenge && <div className={ui.actions}><button className={ui.button} disabled={busy || loading || qr} onClick={() => { setPhone(false); setQr(true) }}>
        {loading ? <LoadingStatus inline>{labels.loading}</LoadingStatus> : phone ? labels.qrSignIn : labels.finish}</button>
        {!phone && <button className={ui.button} onClick={() => setPhone(true)}>{labels.qrPhone}</button>}</div>}
      {qr && <TelegramQr labels={labels} close={() => setQr(false)} connected={qrConnected} usePhone={() => { setQr(false); setPhone(true) }} />}
      {phone && <form key={challenge ? challenge.challenge_id + String(challenge.password) : "phone"} className={ui.stack} onSubmit={event => void submit(event)}>
        {challenge ? challenge.password ?
          <label className={ui.field}>{labels.password}<input className={ui.control} name="password" type="password" autoComplete="current-password" maxLength={256} required /></label> :
          <><p>{labels[challenge.delivery === "sms" ? "codeSms" : challenge.delivery === "email" ? "codeEmail" : "codeApp"]}</p>
            <label className={ui.field}>{labels.code}<input className={ui.control} name="code" inputMode="numeric" autoComplete="one-time-code" pattern="[0-9]{4,8}" required /></label></> :
          <label className={ui.field}>{labels.phone}<input className={ui.control} name="phone" type="tel" autoComplete="tel" placeholder="+1…" maxLength={16} required /></label>}
        <div className={ui.actions}><button className={ui.button} disabled={busy}>{busy ? <LoadingStatus inline>{labels.loading}</LoadingStatus> : labels[challenge ? challenge.password ? "finish" : "verify" : "send"]}</button>
          {challenge && <button className={ui.button} type="button" disabled={busy} onClick={() => { setChallenge(undefined); setError(undefined) }}>{labels.restart}</button>}</div>
      </form>}</>}
    {state?.status === "connected" && <div className={styles.telegramDetails}><TelegramChats settings={settings} labels={labels} refreshStatus={reload} /></div>}
    {error && <p role="alert">{labels[error]}</p>}
  </IntegrationRow>
}

import { GmailIntegration, type GmailStatus } from "./GmailIntegration"
import type { NotificationSettings } from "./notification-settings"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { SystemBrowserLink } from "../../components/SystemBrowserLink"
import { Switch } from "../../components/Switch/Switch"
import { requiresSystemBrowser, workspaceBrowserUrl } from "../../platform/workspace-browser"
import { useCallback, useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { IntegrationRow } from "./IntegrationRow"
import { ServiceScope } from "./ServiceScope"
import styles from "./IntegrationsPage.module.css"
import { useAccount } from "../../features/account/context"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import { useGoogleConnection, type GoogleService } from "../../features/google-calendar/use-google-connection"
import { useGlasses } from "../../platform/even-hub/context"
import { formatDateTime } from "../../platform/format-date"

const calendar = "/api/integrations/google-calendar"
type CalendarStatus = { connected: boolean; configured?: boolean; login_configured?: boolean; email?: string; live_enabled: boolean
  sync_status: string; last_synced_at: string | null }
type Identity = { identities?: { provider: string; email?: string }[] }

export function GoogleIntegration({ settings }: { settings: NotificationSettings }) {
  const { t, i18n } = useTranslation()
  const { api } = useAccount()
  const status = useApiResource<CalendarStatus>(calendar + "/status")
  const gmail = useApiResource<GmailStatus>("/api/integrations/google/gmail", undefined, 10000)
  const identity = useApiResource<Identity>("/api/me")
  const google = identity.value?.identities?.find(item => item.provider === "google")
  const drive = useApiResource<{ client_id: string }>(google ? "/api/integrations/google/drive/config" : undefined)
  const reloadStatus = status.reload
  const reloadIdentity = identity.reload
  const reloadGmail = gmail.reload
  const reload = useCallback(() => { reloadStatus(); reloadIdentity(); reloadGmail() }, [reloadIdentity, reloadStatus, reloadGmail])
  useEffect(() => {
    window.addEventListener("focus", reload)
    return () => window.removeEventListener("focus", reload)
  }, [reload])
  const oauth = useGoogleConnection(reload)
  const glasses = useGlasses()
  const embedded = requiresSystemBrowser(Boolean(glasses))
  const [handoff, setHandoff] = useState<{ service: GoogleService; code: string }>()
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [pendingLive, setPendingLive] = useState<boolean>()
  const value = status.value
  const canLinkAccount = value && !google && !value.connected && (value.login_configured ?? value.configured) !== false
  const canConnectCalendar = value && value.configured !== false && (!value.connected || value.sync_status === "reauthorization_required")
  const [changeService, setChangeService] = useState<GoogleService>("calendar")
  async function change(service: GoogleService, action: () => Promise<unknown>) {
    setError("")
    setChangeService(service)
    setPending(true)
    try { await action() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setPending(false) }
  }
  const renewal = value?.sync_status === "reauthorization_required"
  const calendarState = status.error || value?.configured === false || value?.sync_status === "unavailable"
    ? "Unavailable" : !value ? "Loading…" : renewal ? "Authorization expired" : value.connected ? "Connected" : "Not connected"
  const driveState = identity.error || (google && drive.error) ? "Unavailable" : !identity.value ? "Loading…" :
    !google ? "Not connected" : !drive.value ? "Loading…" : drive.value.client_id ? "Available" : "Unavailable"
  function authorizationProgress(service: GoogleService) {
    const waiting = oauth.flow?.service === service
    const starting = oauth.service === service && oauth.busy
    const refreshing = service === "calendar" ? status.loading : identity.loading || drive.loading
    if (!waiting && !starting && !refreshing) return null
    return <button className={styles.primary} disabled>
      <LoadingStatus inline>{t(waiting ? "Waiting for authorization…" : starting ? "Starting authorization…" : "Checking connection…")}</LoadingStatus>
    </button>
  }
  const browserConnect = (service: GoogleService, label = "Connect in system browser") => <button className={styles.primary} disabled={pending} onClick={() => void change(service, async () => {
    const result = await api<{ code: string }>("/api/auth/browser-handoff", { method: "POST" })
    setHandoff({ service, code: result.code })
  })}>{pending && changeService === service ? <LoadingStatus inline>{t("Loading…")}</LoadingStatus> : t(label)}</button>
  function feedback(service: GoogleService) {
    const failure = (changeService === service && error) || (oauth.service === service && oauth.error) ||
      (service === "calendar" ? status.error : identity.error || drive.error)
    return <>
      {oauth.flow?.service === service && <div className={styles.feedback}>
        <a className={styles.primary} onClick={oauth.reopen} href={oauth.flow.authorization_url} target="_blank" rel="noreferrer">{t("Open Google sign-in")}</a>
        <button className={styles.action} onClick={oauth.cancel}>{t("Cancel")}</button>
      </div>}
      {handoff?.service === service && <p className={styles.feedback}>{t("Use this sign-in code in your browser, then open Settings → Integrations.")} <strong>{handoff.code}</strong>
        <SystemBrowserLink className={styles.action} href={workspaceBrowserUrl("/settings/integrations")}>{t("Open integrations in browser")}</SystemBrowserLink></p>}
      {failure && <p className={styles.feedback} role="alert">{t(failure)}
        {!(oauth.service === service && oauth.error) && <button className={styles.action} onClick={() => { setError(""); reload(); drive.reload() }}>{t("Retry")}</button>}</p>}
    </>
  }
  return <>
    <GmailIntegration key={gmail.value?.email || "disconnected"} status={gmail} settings={settings} oauth={oauth} embedded={embedded} hasGoogleAccount={Boolean(google)} />
    <IntegrationRow title="Google Calendar" mark="GC" feedback={feedback("calendar")} status={t(calendarState)}
      tone={calendarState === "Connected" ? "ready" : renewal ? "warning" : "neutral"}
      description={value?.email || t("Meeting times, titles and participants")}
      action={<>
        {authorizationProgress("calendar") ?? (canConnectCalendar && !oauth.flow && (embedded ? browserConnect("calendar") : <button className={styles.primary} disabled={oauth.busy}
          onClick={() => void oauth.start("calendar")}>{t(value.connected ? "Reconnect Google Calendar" : "Connect Google Calendar")}</button>))}
        {value && value.configured !== false && (google || value.email) && !oauth.flow &&
          (embedded ? (value.connected && !canConnectCalendar && browserConnect("calendar", "Use another Google account")) :
            <button className={styles.action} disabled={pending || oauth.busy}
              onClick={() => void oauth.start("calendar", { chooseAccount: true })}>{t("Use another Google account")}</button>)}
        {value?.connected && <button className={styles.danger} disabled={pending} onClick={() => {
          if (window.confirm(t("Disconnect Calendar and stop automatic import?"))) void change("calendar", async () => {
            await api(calendar, { method: "DELETE" })
            reload()
          })
        }}>{t("Disconnect Calendar")}</button>}
      </>}>
      <ServiceScope service="calendar" />
      {value?.configured === false && <p>{t("Google Calendar authorization is not configured.")}</p>}
      {value?.connected && <>
        <Switch label={t("Automatically import calendar meetings")} disabled={pending || renewal}
          checked={pendingLive ?? Boolean(value.live_enabled)} onChange={enabled => {
            setPendingLive(enabled)
            void change("calendar", async () => {
              const saved = await api<CalendarStatus>(calendar + "/live", { method: "PUT", body: JSON.stringify({ enabled }) })
              status.commit(() => saved)
            }).finally(() => setPendingLive(undefined))
          }} />
        {value.last_synced_at && <p>{t("Last calendar sync")} · {formatDateTime(value.last_synced_at, i18n.language)}</p>}
        {value.sync_status === "unavailable" && <p role="status">{t("Calendar sync temporarily unavailable")}</p>}
      </>}
    </IntegrationRow>
    <IntegrationRow title="Google Drive" mark="GD" feedback={feedback("drive")} status={t(driveState)}
      tone={driveState === "Available" ? "ready" : "neutral"}
      description={t(!google ? "Link Google to select documents" : drive.value?.client_id ? "Select documents in a meeting" :
        drive.error || drive.value ? "Drive Picker unavailable" : "Loading…")}
      action={authorizationProgress("drive") ?? (canLinkAccount && !oauth.flow && (embedded
        ? browserConnect("drive")
        : <button className={styles.primary} disabled={oauth.busy}
          onClick={() => void oauth.start("drive")}>{t("Link Google sign-in")}</button>))}>
      <ServiceScope service="drive" />
      {google && <p>{t("Google sign-in")} · {google.email || t("Connected")}</p>}
    </IntegrationRow>
  </>
}

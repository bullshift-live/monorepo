import { useState } from "react"
import { useTranslation } from "react-i18next"
import { SystemBrowserLink } from "../../components/SystemBrowserLink"
import { Switch } from "../../components/Switch/Switch"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import type { useGoogleConnection } from "../../features/google-calendar/use-google-connection"
import { IntegrationRow } from "./IntegrationRow"
import { NotificationOptions } from "./NotificationOptions"
import type { NotificationPreferences, NotificationSettings } from "./notification-settings"
import styles from "./IntegrationsPage.module.css"

export type GmailStatus = { configured: boolean; connected: boolean; email: string | null; reauthorization_required: boolean; knowledge_enabled?: boolean; knowledge_count?: number; knowledge_status?: "off" | "indexing" | "ready" | "retrying" }
const path = "/api/integrations/google/gmail"

export function GmailIntegration({ status, settings, oauth, embedded, hasGoogleAccount }: {
  status: ReturnType<typeof useApiResource<GmailStatus>>; settings: NotificationSettings
  oauth: ReturnType<typeof useGoogleConnection>; embedded: boolean; hasGoogleAccount: boolean
}) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const [pendingKnowledge, setPendingKnowledge] = useState<boolean>()
  const [disconnecting, setDisconnecting] = useState(false)
  const [error, setError] = useState("")
  const mailbox = status.value
  const prefs = settings.value
  const flow = oauth.flow?.service === "gmail" ? oauth.flow : undefined
  const state = status.error || mailbox?.configured === false ? "Unavailable" : !mailbox ? "Loading…" :
    mailbox.reauthorization_required ? "Authorization expired" : mailbox.connected ? "Connected" : "Not connected"
  const labels = useApiResource<{ items: { id: string; name: string }[] }>(
    mailbox?.connected && !mailbox.reauthorization_required && prefs?.gmailFilter === "labels" ? path + "/labels" : undefined,
    undefined, 30000)
  async function setKnowledge(enabled: boolean) {
    setPendingKnowledge(enabled)
    setError("")
    try {
      const result = await api<GmailStatus>(path + "/knowledge", { method: "PUT", body: JSON.stringify({ enabled }) })
      status.commit(() => result)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPendingKnowledge(undefined) }
  }
  async function disconnect() {
    if (!window.confirm(t("Disconnect Gmail and remove mailbox access?"))) return
    setDisconnecting(true)
    setError("")
    try { await api(path, { method: "DELETE" }); status.reload() }
    catch (cause) { setError(errorMessage(cause)) }
    finally { setDisconnecting(false) }
  }
  const failure = error || status.error || (oauth.service === "gmail" && oauth.error)
  return <IntegrationRow title="Gmail" mark="GM" status={t(state)}
    tone={state === "Connected" ? "ready" : state === "Authorization expired" ? "warning" : "neutral"}
    description={mailbox?.email || t("Unread inbox messages on your glasses")}
    action={<>
      {mailbox?.configured && (!mailbox.connected || mailbox.reauthorization_required) && !flow &&
        <button className={styles.primary} disabled={oauth.busy || !!oauth.flow || disconnecting}
          onClick={() => { setError(""); void oauth.start("gmail", { companion: embedded }) }}>{t(mailbox.reauthorization_required ? "Reconnect Gmail" : "Connect Gmail")}</button>}
      {mailbox?.configured && (hasGoogleAccount || mailbox.email) && !oauth.flow &&
        <button className={styles.action} disabled={oauth.busy || disconnecting}
          onClick={() => { setError(""); void oauth.start("gmail", { companion: embedded, chooseAccount: true }) }}>{t("Use another Google account")}</button>}
      {(mailbox?.connected || mailbox?.reauthorization_required) && <button className={styles.danger} disabled={disconnecting || !!flow}
        onClick={() => void disconnect()}>{t("Disconnect Gmail")}</button>}
    </>}
    feedback={<>
      {flow && <div className={styles.feedback}>
        {flow.companion ? <SystemBrowserLink className={styles.primary} href={flow.authorization_url}>{t("Open Google sign-in")}</SystemBrowserLink> :
          <a className={styles.primary} href={flow.authorization_url} target="_blank" rel="noreferrer" onClick={oauth.reopen}>{t("Open Google sign-in")}</a>}
        {flow.companion && <form className={ui.stack} onSubmit={event => {
          event.preventDefault()
          const receipt = new FormData(event.currentTarget).get("receipt")
          if (typeof receipt === "string") void oauth.confirm(receipt)
        }}>
          <label className={ui.field}>{t("Confirmation code from the Google sign-in window")}
            <input className={ui.control} name="receipt" required maxLength={20} autoComplete="one-time-code" /></label>
          <button className={styles.action} disabled={oauth.busy}>{t("Confirm connection")}</button>
        </form>}
        <button className={styles.action} disabled={oauth.busy} onClick={oauth.cancel}>{t("Cancel")}</button>
      </div>}
      {failure && <p className={styles.feedback} role="alert">{t(failure)}
        {status.error && <button className={styles.action} onClick={status.reload}>{t("Retry")}</button>}</p>}
    </>}>
    <p>{t("Bullshift reads matching mail and uses AI to summarize long messages and suggest replies. Gmail sends a reply when you confirm it on your glasses.")}</p>
    {mailbox?.connected && <>
      <Switch label={t("Use Gmail in workspace knowledge")} checked={pendingKnowledge ?? !!mailbox.knowledge_enabled}
        disabled={pendingKnowledge !== undefined || disconnecting} onChange={enabled => void setKnowledge(enabled)} />
      <p>{t("Index incoming, sent and archived email for Knowledge Base, Memory and meeting hints. Turning this off removes the indexed emails.")}</p>
      {mailbox.knowledge_enabled && <p role="status">
        {t("Indexed emails: {{count}}", {count: mailbox.knowledge_count ?? 0})}
        {mailbox.knowledge_status === "indexing" && " · " + t("Importing email history…")}
        {mailbox.knowledge_status === "retrying" && " · " + t("Sync will retry")}
      </p>}
    </>}
    {mailbox?.connected && prefs && <>
      <Switch label={t("Gmail alerts on glasses")} checked={prefs.gmailEnabled} disabled={settings.disabled}
        onChange={gmailEnabled => void settings.save({ gmailEnabled })} />
      <label className={ui.field}>{t("Messages in glasses inbox")}
        <select className={ui.control} value={prefs.gmailFilter} disabled={settings.disabled}
          onChange={event => void settings.save({ gmailFilter: event.target.value as NotificationPreferences["gmailFilter"] })}>
          <option value="primary">{t("Unread in Primary")}</option>
          <option value="all">{t("All unread inbox messages")}</option>
          <option value="labels">{t("Unread with selected labels")}</option>
        </select>
      </label>
      {prefs.gmailFilter === "labels" && !mailbox.reauthorization_required && <>
        {labels.value && <NotificationOptions title={t("Gmail labels")} options={labels.value.items} selected={prefs.gmailLabelIds.filter(id => labels.value?.items.some(label => label.id === id))}
          disabled={settings.disabled} onChange={gmailLabelIds => void settings.save({ gmailLabelIds })} />}
        {labels.error && <p role="alert">{t(labels.error)} <button onClick={labels.reload}>{t("Retry")}</button></p>}
      </>}
    </>}
  </IntegrationRow>
}

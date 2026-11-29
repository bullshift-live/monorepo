import { SystemBrowserLink } from "../../components/SystemBrowserLink"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useAuthorizationPopup } from "../../platform/use-authorization-popup"
import { requiresSystemBrowser } from "../../platform/workspace-browser"
import { useGlasses } from "../../platform/even-hub/context"
import { ServiceScope } from "../../pages/IntegrationsPage/ServiceScope"
import { IntegrationRow } from "../../pages/IntegrationsPage/IntegrationRow"
import styles from "../../pages/IntegrationsPage/IntegrationsPage.module.css"
import { useTranslation } from "react-i18next"
import { useEffect, useRef, useState, type SubmitEvent } from "react"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../account/context"
import { errorMessage, useApiResource } from "../account/use-api-resource"
import { connectionsPath, connectionStatus, webUrl, type Connection, type Connections } from "./connections"

type Authorization = { connection_id: string; authorization_url: string }
const hostedAuthorization = (value: string) => new URL(value).origin === "https://gbrain.io"
const hasPending = (data: Connections) => data.connections.some(item => item.status === "pending")

function pendingAuthorizationLinks(accountId: string) {
  const memory = new Map<string, string>()
  const key = (id: string) => `workspace.gbrain.authorization.${encodeURIComponent(accountId)}.${encodeURIComponent(id)}`
  return {
    get(id: string) {
      const link = memory.get(id)
      if (link) return link
      try { return webUrl(sessionStorage.getItem(key(id)) || "") } catch { return undefined }
    },
    save(id: string, link: string) {
      memory.set(id, link)
      try { sessionStorage.setItem(key(id), link) } catch { /* Still available on this page. */ }
    },
    remove(id: string) {
      memory.delete(id)
      try { sessionStorage.removeItem(key(id)) } catch { /* Storage may be disabled. */ }
    },
  }
}

export function GBrainSettings() {
  const { t } = useTranslation()
  const { account, api } = useAccount()
  const embedded = requiresSystemBrowser(Boolean(useGlasses()))
  const popup = useAuthorizationPopup(hostedAuthorization, "Invalid authorization link from the server.")
  const closePopup = popup.close
  const popupConnection = useRef<string | undefined>(undefined)
  const list = useApiResource<Connections>(connectionsPath, hasPending)
  const reload = list.reload
  useEffect(() => {
    window.addEventListener("focus", reload)
    return () => window.removeEventListener("focus", reload)
  }, [reload])
  const [expanded, setExpanded] = useState<boolean>()
  const [editor, setEditor] = useState<Connection | "new">()
  const [authorizationLinks] = useState(() => pendingAuthorizationLinks(account.id))
  useEffect(() => {
    for (const connection of list.value?.connections ?? []) {
      if (connection.status === "pending") continue
      authorizationLinks.remove(connection.id)
      if (popupConnection.current === connection.id) {
        closePopup()
        popupConnection.current = undefined
      }
    }
  }, [authorizationLinks, list.value, closePopup])
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const existing = editor && editor !== "new" ? editor : undefined

  async function connect(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const field = (key: string) => {
      const value = form.get(key)
      return typeof value === "string" ? value.trim() : ""
    }
    const clientId = field("client_id")
    const secret = field("client_secret")
    setError("")
    if (secret && !clientId) { setError(t("Enter the client ID for this secret.")); return }
    const server = webUrl(field("server"))
    if (!server) { setError(t("Enter the HTTPS URL of your GBrain MCP endpoint.")); return }
    setBusy(true)
    try {
      const request = () => api<Authorization>(connectionsPath, { method: "POST", body: JSON.stringify({
        name: field("name"), server_url: server,
        ...(clientId && { oauth_client: { client_id: clientId, ...(secret && { client_secret: secret, token_endpoint_auth_method: field("method") }) } }),
      }) })
      const result = await (embedded || new URL(server).origin !== "https://gbrain.io" ? request() : popup.start(request,
        pending => authorizationLinks.save(pending.connection_id, pending.authorization_url), true))
      if (!webUrl(result.authorization_url)) throw new Error("Invalid authorization link from the server.")
      if (!embedded && hostedAuthorization(result.authorization_url)) popupConnection.current = result.connection_id
      authorizationLinks.save(result.connection_id, result.authorization_url)
      setEditor(undefined)
    } catch (cause) {
      setError(errorMessage(cause))
    } finally { setBusy(false); list.reload() }
  }

  async function disconnect(item: Connection) {
    if (!window.confirm(t("Disconnect {{name}} from this account and its meetings?", { name: item.name }))) return
    setBusy(true)
    setError("")
    try {
      await api(`${connectionsPath}/${item.id}`, { method: "DELETE" })
      if (popupConnection.current === item.id) { closePopup(); popupConnection.current = undefined }
      authorizationLinks.remove(item.id)
      list.reload()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  const connections = list.value?.connections ?? []
  const active = connections.filter(connection => connection.status === "connected")
  const needsAccess = connections.some(connection => ["reauthorization_required", "error"].includes(connection.status))
  const pending = connections.some(connection => connection.status === "pending")
  const status = list.error || list.value?.configured === false ? "Unavailable" : !list.value ? "Loading…" :
    needsAccess ? "Action needed" : pending ? "Awaiting authorization" : active.length ? "Connected" : "Not connected"
  return <IntegrationRow title="GBrain" mark="GB" status={t(status)} tone={needsAccess ? "warning" : active.length ? "ready" : "neutral"}
    description={active.length ? active.map(connection => connection.name).join(", ") : t("Knowledge bases searched during meeting preparation")}
    open={expanded ?? Boolean(pending || needsAccess || list.error)} onToggle={setExpanded}
    action={!editor && <>
      {!list.error && (pending || list.loading) &&
        <LoadingStatus>{t(pending ? "Waiting for authorization…" : "Checking connection…")}</LoadingStatus>}
      <button className={styles.action} disabled={busy || list.value?.configured === false}
        onClick={() => { setExpanded(true); setEditor("new"); setError("") }}>{t("Add GBrain connection")}</button>
    </>}>
    <ServiceScope service="gbrain" />
    {list.value?.configured === false && <p role="status">{t("GBrain authorization is not configured.")}</p>}
    {list.value?.configured !== false && list.value?.connections.length === 0 && <p>{t("No GBrain sources connected.")}</p>}
    {list.error && <p role="alert">{list.error} <button className={ui.button} onClick={list.reload}>{t("Retry loading connections")}</button></p>}
    {list.value?.connections.map(item => {
      const authorize = item.status === "pending" && authorizationLinks.get(item.id)
      return <div key={item.id} className={ui.stack}>
      <p><strong>{item.name}</strong> · {t(connectionStatus[item.status])}<br />{item.server_url}</p>
      <div className={ui.actions}>
        {authorize && (embedded || !hostedAuthorization(authorize) ?
          <SystemBrowserLink className={ui.button} href={authorize}>{t("Authorize in GBrain")}</SystemBrowserLink> :
          <a className={ui.button} href={authorize} onClick={event => {
            popup.reopen(event, cause => setError(errorMessage(cause)))
            if (event.defaultPrevented) popupConnection.current = item.id
          }} target="_blank" rel="noopener noreferrer">{t("Authorize in GBrain")}</a>)}
        {item.status === "pending" && !authorize && <p>{t("To restart authorization, disconnect this connection and add it again.")}</p>}
        {(item.status === "reauthorization_required" || item.status === "error") &&
          <button className={ui.button} disabled={busy} onClick={() => { setEditor(item); setError("") }}>{t("Reconnect")}</button>}
        <button className={`${ui.button} ${ui.danger}`} disabled={busy} onClick={() => void disconnect(item)}>{t("Disconnect")} {item.name}</button>
      </div>
    </div>})}
    {editor && <form key={existing?.id ?? "new"} className={ui.stack} onSubmit={event => void connect(event)}>
        <label className={ui.field}>{t("Connection name")}<input className={ui.control} name="name" required maxLength={100} defaultValue={existing?.name ?? "GBrain"} /></label>
        <label className={ui.field}>{t("MCP endpoint")}<input className={ui.control} name="server" type="url" required defaultValue={existing?.server_url} readOnly={Boolean(existing)} placeholder="https://brain.example/mcp" /></label>
        <details><summary>{t("Registered OAuth client (optional)")}</summary>
          <label className={ui.field}>{t("Client ID")}<input className={ui.control} name="client_id" autoComplete="off" maxLength={500} /></label>
          <label className={ui.field}>{t("Client secret")}<input className={ui.control} name="client_secret" maxLength={2000} type="password" autoComplete="off" /></label>
          <label className={ui.field}>{t("Client secret authentication")}<select className={ui.control} name="method">
            <option value="client_secret_post">{t("Request body")}</option><option value="client_secret_basic">{t("HTTP Basic")}</option>
          </select></label>
        </details>
        <div className={ui.actions}><button className={ui.button} disabled={busy}>{busy ? <LoadingStatus inline>{t("Starting authorization…")}</LoadingStatus> : t("Start authorization")}</button>
          <button className={ui.button} type="button" disabled={busy} onClick={() => setEditor(undefined)}>{t("Cancel")}</button></div>
      </form>}
    {error && <p role="alert" className={ui.error}>{error}</p>}
  </IntegrationRow>
}

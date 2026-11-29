import { useEffect, useEffectEvent, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import type { KnowledgeItem } from "../../features/knowledge/types"
import { SystemBrowserLink } from "../../components/SystemBrowserLink"
import { requiresSystemBrowser, workspaceBrowserUrl } from "../../platform/workspace-browser"
import { useGlasses } from "../../platform/even-hub/context"
import { useAuthorizationPopup } from "../../platform/use-authorization-popup"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useAccount } from "../../features/account/context"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import { ServiceScope } from "./ServiceScope"
import { IntegrationRow } from "./IntegrationRow"
import styles from "./IntegrationsPage.module.css"

const allowed = (value: string) => {
  const url = new URL(value)
  return url.origin === "https://api.notion.com" && url.pathname === "/v1/oauth/authorize"
}
const path = "/api/integrations/notion"
type Status = {
  awaiting_confirmation?: boolean
  configured: boolean
  connected: boolean
  workspace_name?: string
  status?: string
  synced_at?: string
}
const messages: Record<string, string> = {
  pending: "Indexing queued",
  syncing: "Indexing pages…",
  ready: "Connected",
  retry: "Sync will retry",
  reconnect: "Authorization expired",
}

function SharedPages() {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const catalog = useApiResource<{ items: KnowledgeItem[] }>(open ? "/api/knowledge" : undefined)
  const pages = catalog.value?.items.filter(page => page.origin === "notion" && page.source_url?.startsWith("https://www.notion.so/"))
  return <details onToggle={event => setOpen(event.currentTarget.open)}>
    <summary>{t("View indexed pages")}</summary>
    {catalog.loading && <LoadingStatus>{t("Loading…")}</LoadingStatus>}
    {catalog.error && <button type="button" onClick={catalog.reload}>{t("Retry")}</button>}
    {pages?.length ? <ul>{pages.map(page => <li key={page.id}>
      <SystemBrowserLink href={page.source_url!}>{page.title}</SystemBrowserLink>
    </li>)}</ul> : !catalog.loading && !catalog.error && <p>{t("No indexed pages yet.")}</p>}
  </details>
}

export function NotionIntegration() {
  const { t, i18n } = useTranslation()
  const { api } = useAccount()
  const status = useApiResource<Status>(path, undefined, 10000)
  const embedded = requiresSystemBrowser(Boolean(useGlasses()))
  const popup = useAuthorizationPopup(allowed, "Invalid authorization link", "link", {
    title: "Notion", loading: t("Opening Notion…"), retry: t("Open Notion"),
    help: t("If Notion does not open, check your connection and try the link below."),
  })
  const [handoff, setHandoff] = useState<{ code: string; expires_at: string; managing: boolean }>()
  const locked = useRef(false)
  const [link, setLink] = useState("")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const value = status.value
  const browserUrl = workspaceBrowserUrl("/settings/integrations")
  const handoffCode = handoff?.managing || !value?.connected ? handoff : undefined
  useEffect(() => {
    if (!handoff) return
    const timer = window.setTimeout(
      () => setHandoff(undefined),
      Math.max(0, Date.parse(handoff.expires_at) - Date.now()),
    )
    return () => window.clearTimeout(timer)
  }, [handoff])
  const receive = useEffectEvent((event: MessageEvent<unknown>) => {
    const data = event.data
    if (!data || typeof data !== "object" || !("type" in data) || !("state" in data) || !("code" in data)) return
    if (!link || !popup.ownsWindow(event.source) || data.type !== "bullshift.notion.confirm") return
    const params = new URL(link).searchParams
    const redirect = params.get("redirect_uri")
    if (
      !redirect ||
      event.origin !== new URL(redirect).origin ||
      !params.get("state") ||
      data.state !== params.get("state")
    )
      return
    if (typeof data.code === "string" && /^[A-F0-9]{16}$/i.test(data.code)) void change("complete", data.code)
  })
  useEffect(() => {
    const listener = (event: MessageEvent) => receive(event)
    window.addEventListener("message", listener)
    return () => window.removeEventListener("message", listener)
  }, [])
  async function change(action: "start" | "complete" | "disconnect", receipt = code) {
    if (locked.current) return
    locked.current = true
    setBusy(true)
    setError("")
    try {
      if (action === "start") {
        if (embedded) {
          const session = await api<{ code: string; expires_at: string }>("/api/auth/browser-handoff", { method: "POST" })
          setHandoff({ ...session, managing: Boolean(value?.connected) })
          return
        }
        const flow = await popup.start(
          () => api<{ authorization_url: string }>(path + "/start", { method: "POST" }),
          () => {},
        )
        setCode("")
        setLink(flow.authorization_url)
        status.reload()
      } else {
        if (action === "disconnect") await api(path, { method: "DELETE" })
        else await api(path + "/complete", { method: "POST", body: JSON.stringify({ code: receipt }) })
        popup.close()
        setHandoff(undefined)
        setLink("")
        setCode("")
        status.reload()
      }
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      locked.current = false
      setBusy(false)
    }
  }
  const state = status.error
    ? "Unavailable"
    : !value
      ? "Loading…"
      : !value.configured
        ? "Unavailable"
        : (messages[value.status ?? ""] ?? "Not connected")
  return (
    <IntegrationRow
      title="Notion"
      mark="N"
      status={t(state)}
      tone={value?.connected ? "ready" : "neutral"}
      description={value?.workspace_name || t("Shared pages")}
      action={
        value?.connected ? (
          <button
            className={styles.danger}
            disabled={busy}
            onClick={() => {
              if (window.confirm(t("Disconnect Notion and remove its indexed pages?"))) void change("disconnect")
            }}
          >
            {t("Disconnect Notion")}
          </button>
        ) : (
          value?.configured &&
          !link &&
          !handoffCode &&
          !value.awaiting_confirmation && (
            <button className={styles.primary} disabled={busy} onClick={() => void change("start")}>
              {busy ? <LoadingStatus inline>{t("Loading…")}</LoadingStatus> : t("Connect Notion")}
            </button>
          )
        )
      }
      feedback={
        <>
          {handoffCode && (
            <div className={styles.feedback}>
              <p>
                {t("Use this sign-in code in your browser, then open Settings → Integrations.")}{" "}
                <strong>{handoffCode.code}</strong>
              </p>
              <SystemBrowserLink className={styles.action} href={browserUrl}>
                {t("Open integrations in browser")} · {new URL(browserUrl).host}
              </SystemBrowserLink>
              <button type="button" className={styles.action} onClick={() => setHandoff(undefined)}>
                {t("Cancel")}
              </button>
            </div>
          )}
          {!handoffCode && (link || value?.awaiting_confirmation) && (
            <form
              className={styles.feedback}
              onSubmit={(event) => {
                event.preventDefault()
                void change("complete")
              }}
            >
              {link && (
                <a
                  href={link}
                  className={styles.action}
                  target="_blank"
                  rel="noreferrer"
                  onClick={(event) => popup.reopen(event, (cause) => setError(errorMessage(cause)))}
                >
                  {t("Choose pages in Notion")}
                </a>
              )}
              <details key={link} open={!link && value?.awaiting_confirmation}>
                <summary>{t("Enter confirmation code manually")}</summary>
                <label className={styles.confirmationCode}>
                  {t("Confirmation code from Notion sign-in")}{" "}
                  <input
                    required
                    pattern="[a-fA-F0-9]{16}"
                    value={code}
                    autoComplete="one-time-code"
                    onChange={(event) => setCode(event.target.value.trim())}
                  />
                </label>
                <button className={styles.primary} disabled={busy || code.length !== 16}>
                  {t("Connect Notion")}
                </button>
              </details>
              {value?.awaiting_confirmation && (
                <button type="button" className={styles.action} disabled={busy} onClick={() => void change("start")}>
                  {t("Start again")}
                </button>
              )}
              {link && !value?.awaiting_confirmation && (
                <button
                  type="button"
                  className={styles.action}
                  disabled={busy}
                  onClick={() => {
                    popup.close()
                    setLink("")
                    setCode("")
                    setError("")
                  }}
                >
                  {t("Cancel")}
                </button>
              )}
            </form>
          )}
          {(error || status.error) && (
            <p role="alert">
              {t(error || status.error)}{" "}
              <button className={styles.action} onClick={status.reload}>
                {t("Retry")}
              </button>
            </p>
          )}
        </>
      }
    >
      <ServiceScope service="notion" />
      {value?.connected && (
        <div>
          {!handoffCode && !link && !value.awaiting_confirmation && (
            <button type="button" className={styles.action} disabled={busy} onClick={() => void change("start")}>
              {t("Choose shared pages")}
            </button>
          )}
          <p>{t("To remove access, open the page in Notion and choose ••• → Connections → Bullshift → Disconnect.")}</p>
          <SharedPages />
        </div>
      )}
      {value?.synced_at && (
        <p>
          {t("Last sync")} · {new Date(value.synced_at).toLocaleString(i18n.language)}
        </p>
      )}
    </IntegrationRow>
  )
}

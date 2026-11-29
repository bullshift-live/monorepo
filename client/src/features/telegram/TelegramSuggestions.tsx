import { useEffect, useState } from "react"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useWorkspace } from "../workspace/context"
import { apiPath } from "../../platform/backend/url"
import { useAccount } from "../account/context"
import { readSuggestionStream, type Snapshot, type Suggestion } from "./suggestion-stream"
import { telegramLocales } from "./telegram-locales"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { useApiResource } from "../account/use-api-resource"
import styles from "./TelegramSuggestions.module.css"
import { formatDateTime } from "../../platform/format-date"

const path = "/api/meeting-suggestions"

export function MeetingSuggestions() {
  const { account } = useAccount()
  const connection = useApiResource<{ status: string }>("/api/integrations/telegram")
  const gmail = useApiResource<{ connected: boolean }>("/api/integrations/google/gmail")
  return connection.value?.status === "connected" || gmail.value?.connected ? <PendingInvitations key={account.id} /> : null
}

function PendingInvitations() {
  const { t, i18n } = useTranslation()
  const language = i18n.language.startsWith("ru") ? "ru" : "en"
  const labels = telegramLocales[language]
  const { refresh } = useWorkspace()
  const { api, token } = useAccount()
  const [snapshot, setSnapshot] = useState<Snapshot>()
  const [retry, setRetry] = useState(0)
  const [offline, setOffline] = useState(false)
  const [busy, setBusy] = useState(false)
  const [accepted, setAccepted] = useState<{ id: string; title: string }>()
  const [expanded, setExpanded] = useState(false)
  const [times, setTimes] = useState<Record<string, string>>({})
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    let timer: ReturnType<typeof setTimeout>
    let backoff = 1000
    const apply = (data: Snapshot) => {
      if (signal.aborted) return
      setSnapshot(data)
      setOffline(false)
      backoff = 1000
    }
    async function connect() {
      try {
        apply(await api<Snapshot>(path, { signal }))
        const response = await fetch(apiPath(path + "/stream"), {
          headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream" }, signal, cache: "no-store",
        })
        if (!response.ok || !response.body) throw new Error("Stream unavailable")
        await readSuggestionStream(response.body, apply)
      } catch { /* Snapshot replay on the next connection repairs missed events. */ }
      if (signal.aborted) return
      setOffline(true)
      timer = setTimeout(() => void connect(), backoff)
      backoff = Math.min(backoff * 2, 30000)
    }
    void connect()
    return () => { controller.abort(); clearTimeout(timer) }
  }, [api, token, retry])

  async function decide(item: Suggestion, action: "accept" | "dismiss") {
    setBusy(true)
    setFailed(false)
    try {
      const entered = times[item.id]
      const scheduledAt = item.proposed_scheduled_at ?? (entered ? new Date(entered).toISOString() : null)
      const result = await api<{ meeting_id?: string }>(path + "/" + encodeURIComponent(item.id) + "/" + action, { method: "POST", body: JSON.stringify(action === "accept" ? { confirmed_scheduled_at: scheduledAt } : {}) })
      if (action === "accept") {
        if (result.meeting_id) setAccepted({ id: result.meeting_id, title: item.title })
        void refresh().catch(() => {})
      }
      setTimes(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => id !== item.id)))
      setSnapshot(previous => previous && ({ suggestions: previous.suggestions.filter(suggestion => suggestion.id !== item.id) }))
    } catch { setFailed(true) }
    finally { setBusy(false); setRetry(value => value + 1) }
  }
  const items = snapshot?.suggestions ?? []
  if (!items.length && !offline && !failed && !accepted) return null
  return <section className={styles.panel} aria-label={labels.suggestions}>
    <header className={styles.header}><h2>{labels.suggestions}</h2></header>
    {items.length > 0 && <ul className={styles.list}>
      {(expanded ? items : items.slice(0, 3)).map(item => <li key={item.id} className={styles.invitation}>
        <div className={styles.detail}>
          <strong>{item.title}</strong>
          <span>{[item.source === "gmail" ? "Gmail" : "Telegram", item.contact_name, item.proposed_scheduled_at && formatDateTime(item.proposed_scheduled_at, language)].filter(Boolean).join(" · ")}</span>
          {item.source === "gmail" && !item.proposed_scheduled_at && <label>
            {t("Date and time")}
            <input type="datetime-local" disabled={busy} value={times[item.id] ?? ""}
              onChange={event => setTimes(previous => ({ ...previous, [item.id]: event.target.value }))} />
          </label>}
        </div>
        <div className={ui.actions}>
          <button className={ui.button} disabled={busy} onClick={() => void decide(item, "accept")}>{labels.accept}</button>
          <button className={`${ui.button} ${ui.ghost}`} disabled={busy} onClick={() => void decide(item, "dismiss")}>{labels.dismiss}</button>
        </div>
      </li>)}
    </ul>}
    {items.length > 3 && <button className={ui.button} aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
      {expanded ? labels.fewer : labels.allSuggestions + " (" + items.length + ")"}
    </button>}
    {accepted && <p role="status">{labels.added} · <Link to={`/meetings/${encodeURIComponent(accepted.id)}`}>{accepted.title}</Link></p>}
    {offline && <p role="status">{labels.stream} <button className={ui.button} onClick={() => setRetry(n => n + 1)}>{labels.retry}</button></p>}
    {failed && <p role="alert">{labels.error}</p>}
  </section>
}

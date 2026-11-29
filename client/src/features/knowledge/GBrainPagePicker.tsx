import { useEffect, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { useAccount } from "../account/context"
import { errorMessage } from "../account/use-api-resource"
import type { Connection } from "../gbrain/connections"
import type { KnowledgeItem } from "./types"
import styles from "./KnowledgePicker.module.css"

type Page = { id: string; title: string }
type Results = { pages: Page[]; query: string; connectionId: string }

export function GBrainPagePicker({ connections, query, full, listedPages, onImporting, onSelect }: {
  connections: Connection[]; query: string; full: boolean
  listedPages: KnowledgeItem[]; onImporting: (busy: boolean) => void; onSelect: (item: KnowledgeItem) => void
}) {
  const { api } = useAccount()
  const { t } = useTranslation()
  const [chosen, setChosen] = useState("")
  const connectionId = connections.find(item => item.id === chosen)?.id ?? connections[0]?.id
  const [results, setResults] = useState<Results>()
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const active = useRef<AbortController | undefined>(undefined)
  useEffect(() => () => active.current?.abort(), [])
  const term = query.trim()
  async function run(action: (signal: AbortSignal) => Promise<void>, importing = false) {
    active.current?.abort()
    const controller = new AbortController()
    active.current = controller
    setBusy(true)
    if (importing) onImporting(true)
    setError("")
    try { await action(controller.signal) }
    catch (cause) { if (!controller.signal.aborted) setError(errorMessage(cause)) }
    finally {
      if (!controller.signal.aborted) setBusy(false)
      if (importing) onImporting(false)
    }
  }
  if (!connectionId) return null
  return <div className={styles.remote}>
    {connections.length > 1 && <select aria-label={t("GBrain connection")} value={connectionId} onChange={event => setChosen(event.target.value)}>
      {connections.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
    </select>}
    <button type="button" disabled={busy || !term} onClick={() => void run(async signal => {
      setResults(undefined)
      const params = new URLSearchParams({ connection_id: connectionId, q: term })
      const { pages } = await api<{ pages: Page[] }>("/api/knowledge/gbrain/search?" + params.toString(), { signal })
      if (!signal.aborted) setResults({ pages, query: term, connectionId })
    })}>{t("Search pages in {{name}}", { name: connections.find(item => item.id === connectionId)?.name })}</button>
    {busy && <span role="status">{t("Loading…")}</span>}
    {error && <p role="alert">{t(error)}</p>}
    {results?.connectionId === connectionId && results.query === term && <>
      {!results.pages.length && <p role="status">{t("No GBrain pages found.")}</p>}
      {results.pages.filter(page => !listedPages.some(item =>
        item.connection_id === connectionId && item.page_ref === page.id)).map(page => <button type="button" key={page.id} disabled={busy || full} onClick={() => void run(async signal => {
        const item = await api<KnowledgeItem>("/api/knowledge/gbrain", { method: "POST", signal,
          body: JSON.stringify({ connection_id: connectionId, page_id: page.id, query: term }) })
        if (!signal.aborted) onSelect(item)
      }, true)}>{t("Add page {{title}}", { title: page.title })}</button>)}
    </>}
  </div>
}

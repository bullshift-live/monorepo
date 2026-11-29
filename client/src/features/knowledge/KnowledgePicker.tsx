import { useState } from "react"
import { useTranslation } from "react-i18next"
import { translateStatus } from "../../i18n"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import type { Connection } from "../gbrain/connections"
import { GBrainPagePicker } from "./GBrainPagePicker"
import type { KnowledgeKind } from "./types"
import { sourceLimit, type useKnowledgeSelection } from "./use-knowledge-selection"
import styles from "./KnowledgePicker.module.css"

const labels: Record<KnowledgeKind, string> = { document: "Document", rule: "Rule", decision: "Decision", gbrain: "GBrain page" }
const marks: Record<KnowledgeKind, string> = { document: "DOC", rule: "R", decision: "D", gbrain: "GB" }

type Props = { selection: ReturnType<typeof useKnowledgeSelection>; connections: Connection[] }

export function KnowledgeEntries({ selection, connections, readOnly }: Props & { readOnly?: boolean }) {
  const { t } = useTranslation()
  const { ids, items, error, ready } = selection
  const connectionName = (id: string | null | undefined) => connections.find(connection => connection.id === id)?.name
  if (!ids.length && !error) return null
  return <section className={styles.container} aria-label={t("Sources from knowledge base")}>
    <div className={styles.heading}><strong>{t("Sources from knowledge base")}</strong><small>{ids.length} / {sourceLimit}</small></div>
    {ids.map(id => {
      const item = items.get(id)
      if (!item) return ready ? <div className={styles.row} key={id}>
        <span className={styles.item}>{t("Source unavailable")}</span>{!readOnly && <button type="button" onClick={() => selection.remove(id)}
          aria-label={t("Remove {{label}}", { label: t("Source unavailable") })}>×</button>}</div> : null
      return <div className={styles.row} key={id}>
        <span className={styles.mark} aria-hidden="true">{item.origin === "notion" ? "N" : item.origin === "gmail" ? "GM" : marks[item.kind]}</span>
        <div className={styles.item}><strong>{item.title}</strong><small>{item.origin === "notion" ? "Notion" : item.origin === "gmail" ? "Gmail" : t(labels[item.kind])} · {translateStatus(selection.pending(id) ? "Pending save" : item.status)}{item.kind === "gbrain" && " · " + (connectionName(item.connection_id) ?? t("Source unavailable"))}{!item.enabled && " · " + t("Hints disabled")}</small></div>
        {!readOnly && <button type="button" aria-label={t("Remove {{label}}", { label: item.title })} onClick={() => selection.remove(id)}>×</button>}
      </div>
    })}
    {error && <p role="alert">{t(error)} <button type="button" onClick={() => selection.reload()}>{t("Retry")}</button></p>}
  </section>
}

export function KnowledgePicker({ selection, connections }: Props) {
  const { t } = useTranslation()
  const [visibleSources, setVisibleSources] = useState(50)
  const [query, setQuery] = useState("")
  const { ids, items, error, ready } = selection
  const term = query.trim().toLocaleLowerCase()
  const connected = connections.filter(item => item.status === "connected")
  const connectionName = (id: string | null | undefined) => connections.find(connection => connection.id === id)?.name
  const unavailable = (id: string | null | undefined) => !connected.some(connection => connection.id === id)
  const matches = [...items.values()].filter(item =>
    (item.kind !== "gbrain" || !unavailable(item.connection_id) || ids.includes(item.id)) &&
    ([item.title, item.origin, t(labels[item.kind])].join(" ")).toLocaleLowerCase().includes(term))
  return <div className={styles.picker} role="group" aria-label={t("Add from knowledge base")}>
    <input className={styles.search} aria-label={t("Search the knowledge base")} placeholder={t("Search documents, rules, decisions, GBrain pages")}
      value={query} onChange={event => { setQuery(event.target.value); setVisibleSources(50) }} onKeyDown={event => {
        if (event.key === "Enter") event.preventDefault()
      }} />
    {error ? <p role="alert">{t(error)} <button type="button" onClick={() => selection.reload()}>{t("Retry")}</button></p> :
      !ready ? <LoadingStatus>{t("Loading sources…")}</LoadingStatus> : <>
        {!matches.length && <p role="status">{t("No matching sources.")}</p>}
        {matches.slice(0,visibleSources).map(item => {
          const checked = ids.includes(item.id)
          return <label key={item.id} className={styles.choice}>
            <input type="checkbox" checked={checked} disabled={selection.importing || (!checked && ids.length >= sourceLimit)}
              onChange={() => checked ? selection.remove(item.id) : selection.add(item.id)} />
            <span className={styles.item}><strong>{item.title}</strong>{item.kind === "gbrain" && <small>{connectionName(item.connection_id) ?? t("Source unavailable")}</small>}{!item.enabled && <small>{t("Hints disabled")}</small>}</span>
            <span className={styles.kind}>{item.origin === "notion" ? "Notion" : item.origin === "gmail" ? "Gmail" : t(labels[item.kind])}</span>
          </label>
        })}
        {matches.length > visibleSources && <button type="button" onClick={() => setVisibleSources(n => n + 50)}>{t("Show more sources")}</button>}
        <GBrainPagePicker connections={connected} query={query} listedPages={matches} onImporting={selection.setImporting}
          full={ids.length >= sourceLimit} onSelect={item => selection.imported(item)} />
      </>}
  </div>
}

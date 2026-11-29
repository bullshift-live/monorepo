import { useState } from "react"
import { useTranslation } from "react-i18next"
import { useApiResource } from "../../features/account/use-api-resource"
import type { DecisionSourceKind, KnowledgeItem } from "../../features/knowledge/types"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import styles from "./KnowledgeBasePage.module.css"

type Source = { id: string; title: string; excerpt: string }

export function DecisionSource({ personId, sources }: { personId: string; sources: KnowledgeItem[] }) {
  const { t } = useTranslation()
  const [choice, setChoice] = useState("")
  const [search, setSearch] = useState("")
  const [query, setQuery] = useState("")
  const external = choice === "call" || choice === "telegram"
  return <>
    <label>{t("Source")}<select name="source" value={choice} onChange={event => {
      setChoice(event.target.value)
      setQuery("")
      setSearch("")
    }}>
      <option value="">{t("No source")}</option>
      {sources.map(item => <option key={item.id} value={item.id}>{item.title}</option>)}
      {personId && <><option value="call">{t("Prior call…")}</option><option value="telegram">{t("Telegram message…")}</option></>}
    </select></label>
    {external && <div className={styles.evidence}>
      <div className={styles.evidenceSearch}>
        <input aria-label={t("Search evidence")} placeholder={t("Search evidence")} maxLength={160} value={search}
          onChange={event => setSearch(event.target.value)} onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); setQuery(search.trim()) }
          }}/>
        <button type="button" onClick={() => setQuery(search.trim())}>{t("Search")}</button>
      </div>
      <EvidenceChoices key={JSON.stringify([personId, choice, query])} personId={personId} kind={choice} query={query}/>
    </div>}
  </>
}

function EvidenceChoices({ personId, kind, query }: { personId: string; kind: DecisionSourceKind; query: string }) {
  const { t } = useTranslation()
  const params = new URLSearchParams({ kind, person_id: personId })
  if (query) params.set("q", query)
  const { value, error, reload } = useApiResource<{ sources: Source[] }>("/api/knowledge/decision-sources?" + params.toString())
  const [id, setId] = useState("")
  const options = value?.sources ?? []
  const selected = options.find(row => row.id === id)
  return <>
    <label>{t(kind === "call" ? "Call excerpt" : "Telegram message")}<select name="source_ref" required value={id} onChange={event => setId(event.target.value)}>
      <option value="">{t("Select an excerpt")}</option>
      {options.map(row => <option key={row.id} value={row.id}>{row.title} · {row.excerpt.slice(0, 140)}</option>)}
    </select></label>
    {error ? <p role="alert">{t(error)} <button type="button" onClick={reload}>{t("Retry")}</button></p>
      : !value ? <LoadingStatus>{t("Loading sources…")}</LoadingStatus>
      : !options.length ? <p role="status">{t("No matching sources.")}</p>
      : selected && <blockquote>{selected.excerpt}</blockquote>}
  </>
}

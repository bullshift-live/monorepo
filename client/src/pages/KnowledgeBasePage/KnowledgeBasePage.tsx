import { Link, useSearchParams } from "react-router-dom"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useApiResource } from "../../features/account/use-api-resource"
import type { KnowledgeItem } from "../../features/knowledge/types"
import { useWorkspace } from "../../features/workspace/context"
import { DocumentList, DocumentUpload } from "./DocumentLibrary"
import { EntryForm, EntryList } from "./LibraryEntries"
import styles from "./KnowledgeBasePage.module.css"

const tabs = { document: "Documents", rule: "Rules", decision: "Decisions" } as const
type Tab = keyof typeof tabs
function inTab(item: KnowledgeItem, tab: Tab) {
  return item.kind === tab || (tab === "document" && item.kind === "gbrain")
}
const tabOrder = Object.keys(tabs) as Tab[]
type Catalog = { items: KnowledgeItem[] }
const processing = (data: Catalog) => data.items.some(item => item.status === "processing")

export function KnowledgeBasePage() {
  const { t, i18n } = useTranslation()
  const { people } = useWorkspace()
  const { value, error, reload, commit } = useApiResource<Catalog>("/api/knowledge", processing)
  const [tab, setTab] = useState<Tab>("document")
  const [visibleDocuments, setVisibleDocuments] = useState(50)
  const [query, setQuery] = useState("")
  function enabledSaved(id: string, enabled: boolean) {
    commit(current => ({ items: current.items.map(item => item.id === id ? { ...item, enabled } : item) }))
  }
  const [params] = useSearchParams()
  const linkedId = params.get("item")
  const catalog = value?.items ?? []
  if (linkedId) {
    const item = catalog.find(row => row.id === linkedId)
    return <main className={styles.page}><div className={styles.content}>
      <Link to="/knowledge">{t("Knowledge base")}</Link>
      {error ? <p role="alert">{t(error)} <button onClick={reload}>{t("Retry")}</button></p>
        : !value ? <LoadingStatus>{t("Loading knowledge base…")}</LoadingStatus>
        : !item ? <p>{t("Source unavailable")}</p>
        : item.kind === "decision" || item.kind === "rule"
          ? <EntryList kind={item.kind} items={[item]} catalog={catalog} onSaved={enabledSaved}/>
          : <DocumentList key={item.id} initialOpenId={item.id} items={[item]} onSaved={enabledSaved}/>}
    </div></main>
  }
  const term = query.trim().toLocaleLowerCase(i18n.language)
  const titles = new Map(catalog.map(item => [item.id, item.title]))
  const items = catalog.filter(item => inTab(item, tab) && (!term || [
    item.title, item.origin, people.find(person => person.id === item.person_id)?.name,
    item.source_id && titles.get(item.source_id), item.source_title, item.date,
  ].some(text => text?.toLocaleLowerCase(i18n.language).includes(term))))
  return <main className={styles.page}><div className={styles.content}>
    <header className={styles.header}><div><h1>{t("Knowledge base")}</h1>
      <p>{t("What the lens can quote besides your chats and calls.")}</p></div>
      <input className={styles.control} type="search" aria-label={t("Search the knowledge base")} placeholder={t("Search")} value={query} onChange={event => { setQuery(event.target.value); setVisibleDocuments(50) }}/>
    </header>
    <div role="tablist" aria-label={t("Knowledge type")} className={styles.tabs}>
      {tabOrder.map((kind, index) => <button key={kind} id={"knowledge-" + kind} role="tab" aria-selected={kind === tab}
        aria-controls="knowledge-panel" tabIndex={kind === tab ? 0 : -1}
        onKeyDown={event => {
          const next = { ArrowRight: (index + 1) % 3, ArrowLeft: (index + 2) % 3, Home: 0, End: 2 }[event.key]
          if (next === undefined) return
          event.preventDefault()
          setTab(tabOrder[next])
          document.getElementById("knowledge-" + tabOrder[next])?.focus()
        }} onClick={() => setTab(kind)}>{t(tabs[kind])}
        {value && <span>{catalog.filter(item => inTab(item, kind)).length}</span>}</button>)}
    </div>
    <div role="tabpanel" id="knowledge-panel" aria-labelledby={"knowledge-" + tab} className={styles.panel}>
      {tab === "document" ? <DocumentUpload reload={reload}/> : <EntryForm key={tab} kind={tab} items={catalog} reload={reload}/>}
      {error ? <p role="alert">{t(error)} <button onClick={reload}>{t("Retry")}</button></p>
        : !value ? <LoadingStatus>{t("Loading knowledge base…")}</LoadingStatus>
        : !items.length ? <p className={styles.empty}>{t(term ? "No matching items." : ({
          document: "No documents yet.", rule: "No rules yet.", decision: "No decisions yet.",
        }[tab]))}</p>
        : tab === "document" ? <><DocumentList items={items.slice(0,visibleDocuments)} onSaved={enabledSaved}/>
          {items.length > visibleDocuments && <button type="button" onClick={() => setVisibleDocuments(n => n + 50)}>{t("Show more sources")}</button>}</> : <EntryList kind={tab} items={items} catalog={catalog} onSaved={enabledSaved}/>}
    </div>
  </div></main>
}

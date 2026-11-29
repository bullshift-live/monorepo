import { useState, type FormEvent } from "react"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { connectionsPath, type Connections } from "../../features/gbrain/connections"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import type { KnowledgeItem, ReminderCondition } from "../../features/knowledge/types"
import { useWorkspace } from "../../features/workspace/context"
import { DecisionSource } from "./DecisionSource"
import { HintSwitch, type OnEnabledSaved } from "./DocumentLibrary"
import styles from "./KnowledgeBasePage.module.css"
import { formatDay } from "../../platform/format-date"

const conditions: Record<ReminderCondition, string> = {
  price: "When price comes up", scope: "When scope comes up", start: "At the start of a call", request: "Only when I ask",
}
type EntryKind = "rule" | "decision"

export function EntryForm({ kind, items, reload }: { kind: EntryKind; items: KnowledgeItem[]; reload: () => void }) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const { people } = useWorkspace()
  const rule = kind === "rule"
  const links = useApiResource<Connections>(!rule && items.some(item => item.kind === "gbrain") ? connectionsPath : undefined)
  const sources = items.filter(item => item.status === "ready" && (item.kind === "document" ||
    (item.kind === "gbrain" && links.value?.connections.some(link => link.id === item.connection_id && link.status === "connected"))))
  const [personId, setPersonId] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const now = new Date()
  const today = new Date(now.valueOf() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10)
  async function add(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = event.currentTarget
    const data = new FormData(form)
    const field = data.get("title")
    const title = typeof field === "string" ? field.trim() : ""
    if (!title) { setError("Enter some text first."); return }
    const source = data.get("source")
    const reference = source === "call" || source === "telegram"
      ? { source_kind: source, source_ref: data.get("source_ref") } : { source_id: source || undefined }
    const body = { kind, title, person_id: data.get("person") || undefined,
      ...(rule ? { condition: data.get("condition") } : { date: data.get("date"), ...reference }) }
    setBusy(true)
    setError("")
    try {
      await api("/api/knowledge", { method: "POST", body: JSON.stringify(body) })
      form.reset()
      setPersonId("")
      reload()
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(false) }
  }
  return <form className={styles.form} onSubmit={event => void add(event)}><label className={styles.field}><strong>{t(rule ? "New rule" : "What was agreed")}</strong>
    <input className={styles.control} name="title" maxLength={2000} required placeholder={t(rule ? "For example: never go below $16k for phase 1" : "For example: weekly reports are not part of phase 1")} /></label>
    <div className={styles.formActions}><label>{t(rule ? "For" : "With")}<select name="person" required={!rule} value={personId} onChange={event => setPersonId(event.target.value)}>
      <option value="">{t(rule ? "Everyone" : "Select a person")}</option>
      {people.map(person => <option key={person.id} value={person.id}>{person.name}</option>)}
    </select></label>
    {rule ? <label>{t("Remind")}<select name="condition">{Object.entries(conditions).map(([value, label]) =>
      <option key={value} value={value}>{t(label)}</option>)}</select></label> : <>
      <DecisionSource key={personId} personId={personId} sources={sources}/>
      <label>{t("Date")}<input name="date" type="date" required defaultValue={today}/></label>
    </>}
    <button className={ui.button + " " + ui.primary} disabled={busy}>{t(rule ? "Add rule" : "Add decision")}</button></div>
    <p>{t(rule ? "Rules are shown only to you, as a quiet reminder on the lens." : "The lens quotes a decision only with its source.")}</p>
    {error && <p role="alert">{t(error)}</p>}
  </form>
}

export function EntryList({ kind, items, catalog, onSaved }: {
  kind: EntryKind; items: KnowledgeItem[]; catalog: KnowledgeItem[]; onSaved: OnEnabledSaved
}) {
  const { t, i18n } = useTranslation()
  const { people } = useWorkspace()
  const groups = kind === "rule" ? [null] : [...new Set(items.map(item => item.person_id ?? null))]
  const names = new Map(people.map(person => [person.id, person.name]))
  return <>{groups.map(personId => {
    const group = kind === "rule" ? items : items.filter(item => (item.person_id ?? null) === personId)
    return <section className={styles.group} key={personId ?? ""}>{kind === "decision" && <h2>{personId && names.get(personId) || t("Unknown person")}, {t("decisionCount", { count: group.length })}</h2>}
      <ul>{group.map(item => <li className={styles.entry} key={item.id}><div><strong>{item.title}</strong>
        <div className={styles.chips}>{kind === "rule" ? <>
          <span>{item.person_id ? names.get(item.person_id) ?? t("Unknown person") : t("Everyone")}</span>
          {item.condition && <span>{t(conditions[item.condition])}</span>}</> : <>
          {item.date && <time dateTime={item.date}>{formatDay(item.date, i18n.language)}</time>}
          {item.source_ref && item.source_kind ? <small>{[t(item.source_kind === "call" ? "Prior call" : "Telegram"), item.source_title].filter(Boolean).join(" · ")}</small>
            : item.source_id ? <small>{catalog.find(source => source.id === item.source_id)?.title ?? t("Source unavailable")}</small> :
            <><small>{t("No source")}</small><span className={styles.warning}>{t("Not quoted without a source")}</span></>}
        </>}</div></div><HintSwitch item={item} onSaved={onSaved}/></li>)}</ul>
    </section>
  })}</>
}

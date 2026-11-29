import { useId, useState } from "react"
import { useTranslation } from "react-i18next"
import { Link } from "react-router-dom"
import { DocumentReader } from "../../components/DocumentReader/DocumentReader"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useApiResource } from "../../features/account/use-api-resource"
import { DocumentExcerpts } from "../KnowledgeBasePage/DocumentLibrary"
import styles from "./PeoplePage.module.css"

type Material = {
  id: string; title: string; kind: string; filename: string | null; meeting_id: string | null; meeting_title: string | null
}
export type MaterialPage = { items: Material[]; offset: number; next_offset: number | null }
export const materialsPerPage = 25

function MeetingPreview({ meeting, id, labelledBy }: { meeting: string; id: string; labelledBy: string }) {
  const { t } = useTranslation()
  const { value, error, reload } = useApiResource<{ content: string | null }>(
    `/api/meetings/${encodeURIComponent(meeting)}/materials/${encodeURIComponent(id)}`)
  if (error) return <p role="alert">{t(error)} <button onClick={reload}>{t("Retry")}</button></p>
  if (!value) return <LoadingStatus>{t("Loading…")}</LoadingStatus>
  if (!value.content) return <p>{t("No preview available.")}</p>
  return <DocumentReader labelledBy={labelledBy}><p className={styles.documentText}>{value.content}</p></DocumentReader>
}

const labels: Record<string, string> = { note: "Note", text: "Note", file: "File", url: "Link",
  document: "Document", decision: "Decision", rule: "Rule", gbrain: "GBrain" }

function MaterialRow({ item }: { item: Material }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const titleId = useId()
  const label = item.filename?.match(/\.([a-z0-9]{1,5})$/i)?.[1].toUpperCase() || t(labels[item.kind] || "File")
  return <li className={styles.materialRow}>
    <small>{label}</small>
    {item.meeting_id || item.kind === "document" ?
      <details onToggle={event => setOpen(event.currentTarget.open)}>
        <summary id={titleId}>{item.title}</summary>
        {open && (item.meeting_id ? <MeetingPreview meeting={item.meeting_id} id={item.id} labelledBy={titleId}/> : <DocumentExcerpts id={item.id}/>)}
      </details> : <span>{item.title}</span>}
    {item.meeting_id && <Link to={`/meetings/${encodeURIComponent(item.meeting_id)}`}>{item.meeting_title}</Link>}
  </li>
}

export function ContactMaterials({ notes, page, offset, error, retry, onPage }: {
  notes: string; page?: MaterialPage; offset: number; error: string; retry: () => void; onPage: (offset: number) => void
}) {
  const { t } = useTranslation()
  return <section className={styles.materials} aria-labelledby="person-files">
    <h3 id="person-files">{t("Notes and files")}</h3>
    {notes && <div className={styles.contactNote}><strong>{t("Contact notes")}</strong><p className={styles.note}>{notes}</p></div>}
    {error ? <p role="alert">{t(error)} <button onClick={retry}>{t("Retry")}</button></p> :
      !page ? <LoadingStatus>{t("Loading…")}</LoadingStatus> :
      page.items.length > 0 ? <ul>{page.items.map(item => <MaterialRow key={`${item.kind}:${item.id}`} item={item}/>)}</ul> :
      !notes && <p className={styles.muted}>{t("No materials attached.")}</p>}
    {offset > 0 && <button className={styles.quiet} onClick={() => onPage(Math.max(0, offset - materialsPerPage))}>{t("Previous materials")}</button>}
    {page && page.next_offset !== null && <button className={styles.quiet} onClick={() => onPage(page.next_offset!)}>{t("Next materials")}</button>}
  </section>
}

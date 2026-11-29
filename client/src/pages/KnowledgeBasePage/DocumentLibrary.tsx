import { DocumentReader } from "../../components/DocumentReader/DocumentReader"
import { Switch } from "../../components/Switch/Switch"
import { useId, useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import { DriveMaterial } from "../../features/google-drive/DriveMaterial"
import type { KnowledgeDetail, KnowledgeItem } from "../../features/knowledge/types"
import styles from "./KnowledgeBasePage.module.css"
import { formatDay } from "../../platform/format-date"

export function DocumentUpload({ reload }: { reload: () => void }) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  async function upload(files: File[]) {
    if (busy || !files.length) return
    setError("")
    try {
      for (const file of files) {
        if (!/\.(pdf|docx|txt|md|markdown)$/i.test(file.name)) throw new Error("Choose a PDF, DOCX, TXT or Markdown file.")
        if (file.size > 20 * 1024 * 1024) throw new Error("Files must be 20 MB or smaller.")
        setBusy(file.name)
        const body = new FormData()
        body.append("file", file)
        await api("/api/knowledge/upload", { method: "POST", body })
      }
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setBusy(""); reload() }
  }

  return <>
    <div className={styles.drop} onDragOver={event => event.preventDefault()} onDrop={event => {
      event.preventDefault()
      void upload(Array.from(event.dataTransfer.files))
    }}>
      <svg aria-hidden="true" width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M12 16V4M7 9l5-5 5 5M4 16v3a1 1 0 0 0 1 1h14a1 1 0 0 0 1-1v-3"/></svg>
      <div className={styles.uploadHelp}><strong>{t("Drop contracts, proposals or notes here")}</strong>
        <p>{t("PDF, DOCX, TXT or Markdown, up to 20 MB. We find the points the lens can quote.")}</p></div>
      <div className={styles.actions}>
        <input hidden ref={input} type="file" multiple accept=".pdf,.docx,.txt,.md,.markdown" onChange={event => {
          void upload(Array.from(event.target.files ?? []))
          event.target.value = ""
        }}/>
        <button className={ui.button + " " + ui.primary} disabled={!!busy} onClick={() => input.current?.click()}>{t("Browse files")}</button>
        <DriveMaterial library refresh={reload} />
      </div>
    </div>
    {busy && <LoadingStatus>{t("Reading {{file}}…", { file: busy })}</LoadingStatus>}
    {error && <p role="alert">{t(error)}</p>}
  </>
}

export type OnEnabledSaved = (id: string, enabled: boolean) => void

export function HintSwitch({ item, onSaved }: { item: KnowledgeItem; onSaved: OnEnabledSaved }) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const [pending, setPending] = useState<boolean>()
  const [error, setError] = useState("")
  async function flip(enabled: boolean) {
    setPending(enabled)
    setError("")
    try {
      await api("/api/knowledge/" + encodeURIComponent(item.id), {
        method: "PATCH", body: JSON.stringify({ enabled }),
      })
      onSaved(item.id, enabled)
    } catch (cause) { setError(errorMessage(cause)) }
    finally { setPending(undefined) }
  }
  return <><Switch checked={pending ?? item.enabled} label={t("Quote on the lens")}
    aria-label={t("Use {{title}} in hints", { title: item.title })} disabled={pending !== undefined} onChange={enabled => void flip(enabled)} />{error && <span role="alert">{t(error)}</span>}</>
}

export function DocumentExcerpts({ id }: { id: string }) {
  const headingId = useId()
  const { t } = useTranslation()
  const { value, error, reload } = useApiResource<KnowledgeDetail>("/api/knowledge/" + encodeURIComponent(id))
  if (error) return <p role="alert">{t(error)} <button onClick={reload}>{t("Retry")}</button></p>
  if (!value) return <LoadingStatus>{t("Loading excerpts…")}</LoadingStatus>
  return <div className={styles.excerpts}><h2 className={styles.excerptHeading} id={headingId}>{t("What the lens can quote")}</h2>
    {value.origin === "notion" && value.source_url?.startsWith("https://www.notion.so/") && <a href={value.source_url} target="_blank" rel="noreferrer">{t("Open in Notion")}</a>}
    {value.passages.length === 0 && <p>{t("No indexed passages.")}</p>}
    {value.passages.length > 0 && <DocumentReader labelledBy={headingId}>
      {value.passages.map((passage, index) => <blockquote key={index}>{passage.text}
        {passage.location && <cite>{passage.location}</cite>}</blockquote>)}
    </DocumentReader>}
  </div>
}

const statusLabels: Record<string, string> = { ready: "Ready", processing: "Processing", failed: "Processing failed" }

export function DocumentList({ items, onSaved, initialOpenId = null }: { initialOpenId?: string | null; items: KnowledgeItem[]; onSaved: OnEnabledSaved }) {
  const { t, i18n } = useTranslation()
  const [open, setOpen] = useState(initialOpenId)
  return <ul className={styles.documents}>{items.map(item => {
    const gmail = item.origin === "gmail"
    const drive = item.origin === "drive"
    const page = item.kind === "gbrain"
    const expandable = item.status === "ready" && !page
    const notion = item.origin === "notion"
    const mark = notion ? "N" : page ? "GB" : gmail ? "GM" : drive ? "GD" : item.title.match(/\.(\w{1,4})$/)?.[1].toUpperCase() || "DOC"
    const date = item.created_at && formatDay(item.created_at, i18n.language)
    return <li key={item.id}><div className={styles.docRow}>
      <button className={styles.expand} disabled={!expandable} aria-expanded={expandable ? open === item.id : undefined} onClick={() => setOpen(open === item.id ? null : item.id)}>
        <span className={styles.mark}>{mark}</span><span className={styles.docText}><strong>{item.title}</strong>
          <small>{[notion && "Notion", page && "GBrain", gmail && "Gmail", drive && "Google Drive", date, !page && t(statusLabels[item.status] || item.status)].filter(Boolean).join(", ")}</small></span>
        {!page && item.passage_count != null && <small>{t("pointsCount", { count: item.passage_count })}</small>}
        {expandable && <svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"><path d="m6 9 6 6 6-6"/></svg>}
      </button><HintSwitch item={item} onSaved={onSaved}/></div>
      {open === item.id && expandable && <DocumentExcerpts id={item.id}/>}
    </li>
  })}</ul>
}

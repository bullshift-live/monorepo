import { useRef, useState } from "react"
import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { errorMessage } from "../account/use-api-resource"
import { DriveMaterial } from "../google-drive/DriveMaterial"
import type { Connection } from "../gbrain/connections"
import { useMeetingSources } from "../gbrain/use-meeting-sources"
import { KnowledgeEntries, KnowledgePicker } from "../knowledge/KnowledgePicker"
import { useKnowledgeSelection } from "../knowledge/use-knowledge-selection"
import { translateStatus } from "../../i18n"
import { useMaterials } from "./materials"
import styles from "./MeetingMaterials.module.css"

type Props = {
  materials: ReturnType<typeof useMaterials>
  knowledge: ReturnType<typeof useKnowledgeSelection>
  connections: Connection[]
  saveForHandoff?: () => Promise<string | undefined>
  readOnly?: boolean
}

export function MeetingMaterials({ materials, knowledge, connections, readOnly, saveForHandoff }: Props) {
  const { t } = useTranslation()
  const fileInput = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  const [source, setSource] = useState<"knowledge" | "url">()
  function addLink() {
    try {
      const url = new URL(materials.link.trim())
      if (url.protocol !== "https:" || url.username || url.password || url.hash || url.href.length > 2048) throw new Error()
      materials.addLink(url.href)
      materials.setLink("")
      materials.setInputError("")
    } catch {
      materials.setInputError(t("Enter a public HTTPS link without credentials or a fragment."))
    }
  }
  return <div className={styles.attachments}>
    <KnowledgeEntries selection={knowledge} connections={connections} readOnly={readOnly} />
    {materials.loadError && <p role="alert">{materials.loadError} <button className={ui.button} type="button" onClick={materials.retry}>{t("Retry loading materials")}</button></p>}
    {materials.loading && <LoadingStatus>{t("Loading…")}</LoadingStatus>}
    {materials.items.map(item => <div className={styles.material} key={item.key}>
      <span className={styles.fileMark} aria-hidden="true">{item.label.startsWith("https://") ? "URL" : t("File")}</span>
      <span className={styles.materialInfo}><strong>{item.label}</strong><small>{translateStatus(item.status)}{item.error && " · " + item.error}</small></span>
      {!readOnly && <button type="button" onClick={item.remove} aria-label={t("Remove {{label}}", { label: item.label })}>×</button>}
    </div>)}
    {readOnly && !materials.items.length && !knowledge.ids.length && knowledge.ready && !materials.loading && !materials.loadError && <p>{t("No materials attached.")}</p>}
    {!readOnly && <>
      <button type="button" className={ui.button} aria-expanded={open} disabled={knowledge.importing} onClick={() => setOpen(!open)}>{t("Add material")}</button>
      {open && <>
        <div className={styles.materialActions}>
          <button type="button" disabled={knowledge.importing} aria-pressed={source === "knowledge"} onClick={() => setSource("knowledge")}>{t("Add from knowledge base")}</button>
          <button type="button" disabled={knowledge.importing} onClick={() => fileInput.current?.click()}>{t("From device")}</button>
          <button type="button" disabled={knowledge.importing} aria-pressed={source === "url"} onClick={() => setSource("url")}>{t("From URL")}</button>
          <DriveMaterial meetingId={materials.savedId} saveForHandoff={saveForHandoff} refresh={materials.retry} onSelect={materials.addDrive} />
        </div>
        {source === "knowledge" && <KnowledgePicker selection={knowledge} connections={connections} />}
        <input hidden ref={fileInput} aria-label={t("Attach text or Markdown files (up to 1 MiB each)")} type="file" multiple accept=".txt,.md" onChange={event => {
            const files = Array.from(event.currentTarget.files ?? [])
            if (files.some(file => file.size > 1024 * 1024 || !/\.(md|txt)$/i.test(file.name))) {
              materials.setInputError(t("Select .txt or .md files of up to 1 MiB each."))
            } else {
              materials.addFiles(files)
              materials.setInputError("")
            }
            event.currentTarget.value = ""
          }} />
        {source === "url" && <div className={styles.link}>
          <label className={ui.field}>{t("Public HTTPS text or Markdown link")}<input className={ui.control} inputMode="url" placeholder="https://…" value={materials.link} onChange={event => materials.setLink(event.target.value)} /></label>
          <button className={ui.button} type="button" disabled={!materials.link.trim()} onClick={addLink}>{t("Add link")}</button>
        </div>}
      </>}
      {materials.inputError && <p role="alert" className={ui.error}>{materials.inputError}</p>}
    </>}
  </div>
}

function DetailMaterials({ meetingId, readOnly, reset }: { meetingId: string; readOnly: boolean; reset: () => void }) {
  const { t } = useTranslation()
  const materials = useMaterials(meetingId)
  const knowledge = useKnowledgeSelection(meetingId)
  const sources = useMeetingSources(meetingId)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  async function save() {
    if (materials.link.trim()) {
      materials.setInputError(t("Add the material link or clear it before saving."))
      return
    }
    setBusy(true)
    setError("")
    try {
      await materials.save(meetingId)
      await knowledge.save(meetingId)
      reset()
    } catch (cause) {
      setError(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  return <fieldset className={styles.section} disabled={busy}>
    <MeetingMaterials materials={materials} knowledge={knowledge} connections={sources.choices} readOnly={readOnly} />
    {error && <p role="alert" className={ui.error}>{error}</p>}
    {(materials.dirty || knowledge.dirty || materials.link) && <div className={styles.materialActions}>
      <button type="button" disabled={knowledge.importing} onClick={() => void save()}>{t("Save materials")}</button>
      <button type="button" disabled={knowledge.importing} onClick={reset}>{t("Cancel")}</button>
    </div>}
  </fieldset>
}

export function MeetingDetailMaterials({ meetingId, readOnly }: { meetingId: string; readOnly: boolean }) {
  const [revision, setRevision] = useState(0)
  return <DetailMaterials key={`${meetingId}:${revision}`} meetingId={meetingId} readOnly={readOnly} reset={() => setRevision(n => n + 1)} />
}

import { useState } from "react"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { translateStatus } from "../../i18n"
import { useAccount } from "../../features/account/context"
import { ApiError } from "../../features/account/request"
import { errorMessage } from "../../features/account/use-api-resource"
import { useWorkspace } from "../../features/workspace/context"

export type Observation = {
  person_id: string
  person_name: string
  text: string
  evidence: { event_id: number; segment_index: number; transcript: string }[]
  stale: boolean
}
export type SavedNote = { person_id: string; text: string }

type Props = {
  observation: Observation
  savedText?: string
  path: string
  reload: () => void
}

export function ParticipantObservation({ observation, savedText, path, reload }: Props) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const { refresh } = useWorkspace()
  const [draft, setDraft] = useState(observation.text)
  const [selected, setSelected] = useState(false)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState("")
  const [receipt, setReceipt] = useState<string>()
  const confirmed = savedText ?? receipt
  const eligible = !observation.stale && observation.evidence.length > 0
  const name = observation.person_name

  async function save() {
    if (!eligible || !selected || !draft.trim() || confirmed !== undefined || pending) return
    setPending(true)
    setError("")
    try {
      const result = await api<{ saved_behavior_notes: SavedNote[] }>(path, { method: "PATCH", body: JSON.stringify({
        save_participant_observation: { person_id: observation.person_id, text: draft.trim() },
      }) })
      setReceipt(result.saved_behavior_notes.find(note => note.person_id === observation.person_id)?.text)
      reload()
      void refresh().catch(() => {})
    } catch (cause) {
      setError(errorMessage(cause))
      if (cause instanceof ApiError && cause.status === 409) {
        setSelected(false)
        reload()
      }
    } finally {
      setPending(false)
    }
  }

  return <article aria-label={name} className={ui.card}>
    <h3 className={ui.subheading}>{name}</h3>
    {!eligible && <p role="status">{confirmed === undefined
      ? t("Speaker evidence is no longer valid. This suggestion cannot be saved.")
      : t("The speaker for this evidence changed after the note was saved.")}</p>}
    {observation.evidence.map(item => <blockquote key={item.event_id + "-" + item.segment_index}>{item.transcript}</blockquote>)}
    {confirmed !== undefined ? <>
      <strong>{t("Saved to contact notes")}</strong>
      <p>{confirmed}</p>
    </> : <label className={ui.field}>
      {t("Observation about {{name}}", { name })}
      <textarea className={ui.control} rows={3} maxLength={2000} value={draft}
        disabled={!eligible || pending} onChange={event => setDraft(event.target.value)} />
    </label>}
    {(confirmed !== undefined || draft !== observation.text) && <details>
      <summary>{t("Original suggestion")}</summary><p>{observation.text}</p>
    </details>}
    {confirmed === undefined && eligible && <>
      <label><input type="checkbox" checked={selected} disabled={pending}
        onChange={event => setSelected(event.target.checked)} /> {t("Add to {{name}}’s contact notes", { name })}</label>
      <div><button className={ui.button} type="button" disabled={pending || !selected || !draft.trim()}
        onClick={() => void save()}>{t("Save observation")}</button></div>
    </>}
    {error && <p role="alert">{translateStatus(error)}</p>}
  </article>
}

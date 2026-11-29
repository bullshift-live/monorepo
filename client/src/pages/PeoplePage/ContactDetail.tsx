import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate } from "react-router-dom"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { errorMessage, useApiResource } from "../../features/account/use-api-resource"
import type { Meeting } from "../../features/meetings/model"
import { ContactVoiceProfile } from "../../features/voice-profile/ContactVoiceProfile"
import { useWorkspace, type Person } from "../../features/workspace/context"
import { ContactPortrait, ContactProfileFields, type TelegramPortrait } from "./ContactPortrait"
import { ContactCommitments, type Commitment } from "./ContactCommitments"
import { ContactMaterials, materialsPerPage, type MaterialPage } from "./ContactMaterials"
import { PersonEditor } from "./PersonEditor"
import styles from "./PeoplePage.module.css"

import { TelegramActionEvidence, type ActionEvidence } from "./TelegramActionEvidence"
import { formatDay } from "../../platform/format-date"

type ContactHistory = {
  telegram_agreements?: { id: string; text: string; evidence: ActionEvidence[] }[]
  agreements?: string[]
  recent_reports: { meeting_id: string; title: string; summary: string }[]
  telegram_portrait?: TelegramPortrait
  open_commitments: Commitment[]
}

function waitingForDescription(detail: ContactHistory) {
  return detail.telegram_portrait?.about_status === "pending"
}

export function ContactDetail({ person, history }: { person: Person; history: Meeting[] }) {
  const { t, i18n } = useTranslation()
  const { api } = useAccount()
  const { refresh } = useWorkspace()
  const navigate = useNavigate()
  const path = `/api/people/${encodeURIComponent(person.id)}`
  const { value: detail, error, reload } = useApiResource<ContactHistory>(path, waitingForDescription, 30_000)
  const [failure, setFailure] = useState("")
  const [editing, setEditing] = useState(false)
  const [busy, setBusy] = useState(false)
  const [commitmentVersion, setCommitmentVersion] = useState(0)
  const [deleted, setDeleted] = useState(false)
  const [materialOffset, setMaterialOffset] = useState(0)
  const materials = useApiResource<MaterialPage>(`${path}/materials?offset=${materialOffset}&limit=${materialsPerPage}`, undefined, 30_000)
  const materialPage = materials.value?.offset === materialOffset ? materials.value : undefined
  const query = new URLSearchParams({ personId: person.id }).toString()
  const current = error ? undefined : detail
  const reports = current?.recent_reports ?? []
  const commitments = current?.open_commitments ?? []
  const portrait = current?.telegram_portrait
  const agreements = current?.agreements ?? portrait?.sections?.agreements ?? []
  const hasOtherMemory = Boolean(materialOffset || materialPage?.items.length || person.notes || history.length || reports.length || commitments.length || agreements.length)
  const hasPortrait = Boolean(portrait && (portrait.about_status === "pending" ||
    (portrait.about_status === "ready" && portrait.about) || (!portrait.about_status && !portrait.sections && portrait.summary) ||
    portrait.facts.length || Object.values(portrait.sections ?? {}).some(items => items.length)))
  const hasMemory = hasOtherMemory || hasPortrait
  const empty = Boolean((current || error) && materialPage && !materials.error && !hasMemory)

  async function remove() {
    if (!deleted && !window.confirm(t("Delete contact {{name}}?", { name: person.name }))) return
    setBusy(true)
    setFailure("")
    try {
      if (!deleted) {
        await api(path, { method: "DELETE" })
        setDeleted(true)
      }
      await refresh()
      void navigate("/people", { replace: true })
    } catch (cause) {
      setFailure(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  async function complete(id: string) {
    setBusy(true)
    setFailure("")
    try {
      await api(`/api/commitments/${encodeURIComponent(id)}`, {
        method: "PATCH", body: JSON.stringify({ status: "done" }),
      })
      setCommitmentVersion(version => version + 1)
      reload()
    } catch (cause) {
      setFailure(errorMessage(cause))
    } finally {
      setBusy(false)
    }
  }

  return <article className={styles.profile}>
    <header className={styles.profileHeader}>
      <div><h2>{person.name}</h2><p className={styles.muted}>{t("meetingCount", { count: history.length })}</p></div>
      <div className={ui.actions}>
        <Link className={styles.secondary} to={`/memory?${query}`}>{t("Ask memory")}</Link>
        <Link className={styles.primary} to={`/meetings/new?${query}`}>{t("Prepare for next call")}</Link>
      </div>
    </header>

    {error && <p role="alert">{t(error)} <button className={styles.quiet} onClick={reload}>{t("Retry loading contact")}</button></p>}
    {!detail && !error && <LoadingStatus>{t("Loading contact…")}</LoadingStatus>}
    {failure && <p role="alert">{t(failure)}</p>}

    <div className={styles.profileBody}>
      <div className={styles.sections}>
        {empty && <section className={styles.empty}>
          <h3>{t("Nothing in memory yet")}</h3>
          <p>{t("Add contact notes or confirm a meeting report to start this person’s history.")}</p>
          {!editing && <button className={styles.secondary} onClick={() => setEditing(true)}>{t("Add contact notes")}</button>}
        </section>}
        {portrait && (hasPortrait || (hasOtherMemory && portrait.about_status)) && <ContactPortrait portrait={portrait} />}
        {current && <>
          <ContactProfileFields sections={portrait?.sections} />
          {!empty && <section className={styles.card} aria-labelledby="person-agreements">
            <h3 id="person-agreements">{t("Agreements")}</h3>
            {agreements.length ? <ul className={styles.portraitFacts}>{agreements.map(line => <li key={line}>
              <span>{line}</span>
              {current.telegram_agreements?.filter(item => item.text === line).map(item =>
                <TelegramActionEvidence key={item.id} contact={person.name} evidence={item.evidence} />)}
            </li>)}</ul> :
              <p className={styles.muted}>{t("No agreements recorded.")}</p>}
          </section>}
          <ContactCommitments contact={person.name} personId={person.id} items={commitments} busy={busy || deleted}
            complete={id => void complete(id)} revision={commitmentVersion} />
          {!empty && <section className={styles.card} aria-labelledby="person-reports">
            <h3 id="person-reports">{t("Confirmed reports")}</h3>
            {reports.length ? <ul className={styles.reports}>{reports.map(report => <li key={report.meeting_id}>
              <Link to={`/meetings/${report.meeting_id}/report`}>{report.title}</Link>
              {report.summary && <p>{report.summary}</p>}
            </li>)}</ul> : <p className={styles.muted}>{t("No confirmed reports yet.")}</p>}
          </section>}
        </>}

        <section className={styles.controls} aria-label={t("Contact details")}>
          <div className={ui.actions}>
            <button className={styles.secondary} disabled={deleted} aria-expanded={editing} onClick={() => setEditing(!editing)}>{editing ? t("Cancel") : t("Edit contact")}</button>
            <button className={deleted ? styles.secondary : styles.danger} disabled={busy} onClick={() => void remove()}>{deleted ? t("Retry") : t("Delete contact")}</button>
          </div>
          {editing && <PersonEditor initial={person} onSaved={() => { setEditing(false); reload() }} />}
        </section>
      </div>
      <aside className={styles.rail}>
        <section aria-labelledby="person-meetings">
          <h3 id="person-meetings">{t("Meetings")}</h3>
          {history.length ? <ul className={styles.meetings}>{history.map(meeting => <li key={meeting.id}>
            <Link to={`/meetings/${meeting.id}${meeting.status === "Finished" ? "/report" : ""}`}>
              <strong>{meeting.title}</strong>
              <span>{meeting.date ? formatDay(meeting.date, i18n.language) : t("Unscheduled")}{meeting.time && ` · ${meeting.time}`}</span>
              <span>{t(meeting.type)} · {t(meeting.status)}</span>
            </Link>
          </li>)}</ul> : <p className={styles.muted}>{t("No meetings yet.")}</p>}
        </section>
        <ContactMaterials notes={person.notes} page={materialPage} offset={materialOffset} onPage={setMaterialOffset}
          error={materials.error} retry={materials.reload} />
        <ContactVoiceProfile personId={person.id} />
      </aside>
    </div>
  </article>
}

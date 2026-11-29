import { useState } from "react"
import { useTranslation } from "react-i18next"
import { Link, useNavigate, useParams } from "react-router-dom"
import { Page } from "../../components/Page/Page"
import { useWorkspace } from "../../features/workspace/context"
import { ContactDetail } from "./ContactDetail"
import { PersonEditor } from "./PersonEditor"
import styles from "./PeoplePage.module.css"

export function PeoplePage() {
  const { t } = useTranslation()
  const { person: id } = useParams()
  const navigate = useNavigate()
  const { people, meetings } = useWorkspace()
  const [adding, setAdding] = useState(false)
  const selected = id ? people.find(person => person.id === id) : people[0]
  const meetingCounts = new Map<string, number>()
  for (const meeting of meetings) {
    for (const personId of meeting.participantIds ?? []) {
      meetingCounts.set(personId, (meetingCounts.get(personId) ?? 0) + 1)
    }
  }
  const addButton = <button className={styles.quiet} type="button" aria-expanded={adding}
    onClick={() => setAdding(!adding)}>{adding ? t("Cancel") : t("Add contact")}</button>
  const editor = adding && <PersonEditor onSaved={saved => {
    setAdding(false)
    void navigate(`/people/${saved}`)
  }} />
  return <Page className={styles.page}>
    <div className={styles.layout} data-detail={Boolean(id)}>
      <div className={styles.directory}>
        <header className={styles.directoryHeader}>
          <h1>{t("People")}</h1>
          <Link className={styles.back} to="/people" onClick={() => setAdding(false)}>{t("Back to people")}</Link>
          {addButton}
        </header>
        {editor}
        {people.length ? <nav className={styles.people} aria-label={t("People")}>
          {people.map(person => <Link key={person.id} className={styles.person}
            aria-current={person.id === selected?.id ? "page" : undefined}
            to={`/people/${person.id}`} onClick={() => setAdding(false)}>
            <strong>{person.name}</strong><span>{t("meetingCount", { count: meetingCounts.get(person.id) ?? 0 })}</span>
          </Link>)}
        </nav> : <p className={styles.muted}>{t("No contacts yet.")}</p>}
      </div>
      <div className={styles.detail}>
        {selected ? <ContactDetail key={selected.id} person={selected}
          history={meetings.filter(meeting => meeting.participantIds?.includes(selected.id))} /> :
          id && <p className={styles.muted}>{t("Contact not found.")}</p>}
      </div>
    </div>
  </Page>
}

import { useRef, type Dispatch, type SetStateAction } from "react"
import { useTranslation } from "react-i18next"
import type { Contact } from "../../features/meetings/mapping"
import { MAX_PARTICIPANTS, matchingContacts, type ParticipantRow } from "./participants"
import styles from "./MeetingFormPage.module.css"

type Props = {
  people: ParticipantRow[]
  setPeople: Dispatch<SetStateAction<ParticipantRow[]>>
  contacts: Contact[]
  omitted?: boolean
}

export function ParticipantFields({ people, setPeople, contacts, omitted }: Props) {
  const { t } = useTranslation()
  const container = useRef<HTMLDivElement>(null)
  const count = people.filter(person => person.name.trim()).length
  const nextId = (people.at(-1)?.id ?? -1) + 1
  const suggestions = contacts.filter(contact => !people.some(person => person.contactId === contact.id ||
    (!person.contactId && person.name.toLocaleLowerCase() === contact.name.toLocaleLowerCase())))

  function update(id: number, changes: Partial<ParticipantRow>) {
    setPeople(previous => previous.map(person => person.id === id ? { ...person, ...changes } : person))
  }

  function add(contact?: Contact) {
    const empty = people.find(person => !person.name.trim() && !person.email)
    if (empty && contact) update(empty.id, { name: contact.name, contactId: contact.id })
    else if (!empty && people.length < MAX_PARTICIPANTS) {
      setPeople([...people, { id: nextId, name: contact?.name ?? "", contactId: contact?.id }])
    }
    if (!contact) requestAnimationFrame(() => container.current?.querySelector<HTMLInputElement>(`[data-row="${empty?.id ?? nextId}"]`)?.focus())
  }

  return <fieldset className={styles.section}>
    <legend>{t("Participants")} <small>{count} / {MAX_PARTICIPANTS}</small></legend>
    {omitted && <p>{t("Google omitted some attendee details. You can add missing participants.")}</p>}
    <div ref={container} className={styles.chips}>
      {people.map((person, index) => <span key={person.id} className={person.name ? styles.chip : styles.newPerson}>
        <input aria-label={`${t("Participant")} ${index + 1}`} data-row={person.id} maxLength={200} name="participant"
          size={person.name ? Math.max(3, Math.min(34, Array.from(person.name).length + 1)) : 24}
          placeholder={t("Add a contact or type a new name")} value={person.name} list="known-participants"
          onChange={event => update(person.id, { name: event.target.value, contactId: undefined })}
          onKeyDown={event => {
            if (event.key === "Enter") { event.preventDefault(); add() }
          }} />
        {(person.name || people.length > 1) && <button type="button" aria-label={t("Remove participant {{number}}", { number: index + 1 })}
          onClick={() => setPeople(people.filter(row => row.id !== person.id))}>×</button>}
      </span>)}
      {people.every(person => person.name.trim()) && people.length < MAX_PARTICIPANTS &&
        <button type="button" className={styles.addPerson} aria-label={t("Add participant")} onClick={() => add()}>{t("Add a contact or type a new name")}</button>}
    </div>
    <datalist id="known-participants">{[...new Set(contacts.map(contact => contact.name))].map(name => <option key={name} value={name} />)}</datalist>
    {people.map((person, index) => {
      const matches = matchingContacts(contacts, person.name)
      if (!person.email && matches.length <= 1) return null
      return <div key={person.id} className={styles.resolve}>
        {person.email && <small>{person.email}</small>}
        {(matches.length > 1 || (person.email && matches.length > 0)) && <label>{t("Choose contact for participant")} {index + 1}
          <select required value={person.contactId ?? ""} onChange={event => update(person.id, { contactId: event.target.value })}>
            <option value="">{t("Select a contact")}</option>
            {person.email && <option value="new">{t("Create a new contact")}</option>}
            {matches.map(contact => <option key={contact.id} value={contact.id}>{contact.name}{contact.notes && ` · ${contact.notes.slice(0, 80)}`} · {contact.id}</option>)}
          </select>
        </label>}
      </div>
    })}
    {suggestions.length > 0 && count < MAX_PARTICIPANTS && <div className={styles.suggestions}>
      <span>{t("Suggestions")}</span>{suggestions.slice(0, 3).map(contact => <button key={contact.id} type="button" onClick={() => add(contact)}>+ {contact.name}</button>)}
    </div>}
  </fieldset>
}

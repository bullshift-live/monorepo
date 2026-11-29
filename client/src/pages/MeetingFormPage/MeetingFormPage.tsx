import { useSelectedChats, chatLabel } from "../../features/telegram/use-selected-chats"
import { useApiResource } from "../../features/account/use-api-resource"
import { NotificationOptions } from "../IntegrationsPage/NotificationOptions"
import { MeetingMaterials } from "../../features/meeting-materials/MeetingMaterials"
import { useKnowledgeSelection } from "../../features/knowledge/use-knowledge-selection"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useTranslation } from "react-i18next"
import { MeetingSources } from "../../features/gbrain/MeetingSources"
import { useMeetingSources } from "../../features/gbrain/use-meeting-sources"
import { useEffect, useRef, useState } from "react"
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom"
import { Page } from "../../components/Page/Page"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useWorkspace } from "../../features/workspace/context"
import { blankMeeting, meetingTypes, participantNames, uniqueParticipantNames, type Meeting } from "../../features/meetings/model"
import { useAccount } from "../../features/account/context"
import { apiType, mapMeeting, type ApiMeeting, type Contact, type NextDraft } from "../../features/meetings/mapping"
import { useCalendarDraft } from "../../features/google-calendar/draft"
import type { CalendarEvent } from "../../features/google-calendar/calendar"
import { calendarDraftMeeting, scheduledAt } from "./calendar-draft"
import { matchingContacts, saveParticipants, type ParticipantRow } from "./participants"
import { useMaterials } from "../../features/meeting-materials/materials"
import { ParticipantFields } from "./ParticipantFields"
import styles from "./MeetingFormPage.module.css"

const typeHints = {
  "Technical dispute": "Facts and decisions first",
  "Negotiation": "Price, scope, limits",
  "Interview": "Claims and follow-ups",
  "First meeting": "Little or no history",
} as const

function MeetingForm({ initial, defaults, imported }: { initial: Meeting; defaults?: NextDraft; imported?: CalendarEvent }) {
  const { t, i18n } = useTranslation()
  const navigate = useNavigate()
  const { people: contacts, refresh } = useWorkspace()
  const { api } = useAccount()
  const knownContacts = useRef(new Map<string, Contact>())
  const formRef = useRef<HTMLFormElement>(null)
  const savedId = useRef(initial.id)
  const [requestId] = useState(() => crypto.randomUUID())
  const firstCreatePayload = useRef<string | null>(null)
  const createPayloadChanged = useRef(false)
  const [busy, setBusy] = useState(false)
  const [people, setPeople] = useState<ParticipantRow[]>(() => {
    const names = participantNames(initial)
    return (names.length ? names : [""]).map((name, id) => ({
      id, name, contactId: initial.participantIds?.[id], email: imported?.attendees[id]?.email,
    }))
  })
  const [type, setType] = useState(initial.type)
  const [title, setTitle] = useState(initial.title)
  const [context, setContext] = useState(initial.context)
  const [goals, setGoals] = useState(() => (initial.goals.length ? initial.goals : [""]).map((text, id) => ({ text, id })))
  const participantCount = people.filter(person => person.name.trim()).length
  const goalCount = goals.filter(goal => goal.text.trim()).length
  const chats = useSelectedChats()
  const chatSelection = useApiResource<string[]>(initial.id ? `/api/meetings/${initial.id}/telegram-chats` : undefined)
  const [editedChats, setEditedChats] = useState<string[]>()
  const participantLinks = people.flatMap(person => {
    if (person.contactId) return [person.contactId]
    const matches = matchingContacts(contacts, person.name)
    return matches.length === 1 && !person.email ? [matches[0].id] : []
  })
  const contactSources = contacts.filter(contact => participantLinks.includes(contact.id))
  const materials = useMaterials(initial.id)
  const knowledge = useKnowledgeSelection(initial.id)
  const sources = useMeetingSources(initial.id)
  const [error, setError] = useState("")
  async function save(action: "draft" | "prepare" | "drive") {
    const form = formRef.current
    if (!form || busy || knowledge.importing || !form.reportValidity()) return
    const fields = new FormData(form)
    const field = (name: string) => {
      const value = fields.get(name)
      return typeof value === "string" ? value.trim() : ""
    }
    if (!field("title") || field("title").length > 200) {
      setError(t("Enter a meeting title of up to 200 characters."))
      return
    }
    if (people.some(person => person.name.trim().length > 200)) {
      setError(t("Participant names must be 200 characters or shorter."))
      return
    }
    const goalTexts = goals.map(goal => goal.text.trim()).filter(Boolean)
    if (!goalTexts.length || goalTexts.length > 3 || new Set(goalTexts).size !== goalTexts.length || goalTexts.some(goal => goal.length > 1000)) {
      setError(t("Enter one to three different goals of up to 1,000 characters each."))
      return
    }
    const date = field("date")
    const time = field("time")
    if (Boolean(date) !== Boolean(time)) {
      setError(t("Enter both a date and a time, or leave both empty."))
      return
    }
    if (materials.link.trim()) {
      materials.setInputError(t("Add the material link or clear it before saving."))
      return
    }
    setError("")
    setBusy(true)
    try {
      const participantIds = await saveParticipants(people, contacts, knownContacts.current,
        name => api<Contact>("/api/people", { method: "POST", body: JSON.stringify({ name }) }),
        name => t("Choose which contact to add for {{name}}.", { name }),
        t("A meeting can have up to 20 participants."),
      )
      const body = {
        ...(defaults && { user_role: defaults.user_role, language: defaults.language, hint_frequency: defaults.hint_frequency, hint_types: defaults.hint_types }),
        title: field("title"), type: apiType(type),
        person_ids: participantIds,
        scheduled_at: date ? scheduledAt(date, time, initial, imported) : null,
        instructions: field("context"), goals: goalTexts,
      }
      const id = savedId.current
      const payload = JSON.stringify(body)
      if (!id) {
        firstCreatePayload.current ??= payload
        if (firstCreatePayload.current !== payload) createPayloadChanged.current = true
      }
      const saved = await api<ApiMeeting>(id ? `/api/meetings/${id}` : "/api/meetings", {
        method: id ? "PATCH" : "POST", body: id ? payload : JSON.stringify({ ...body, request_id: requestId }),
      })
      savedId.current = saved.id
      // A replay can return the draft as originally submitted, before edits made while retrying.
      if (!id && createPayloadChanged.current) await api(`/api/meetings/${saved.id}`, { method: "PATCH", body: payload })
      if (editedChats) await api(`/api/meetings/${saved.id}/telegram-chats`, {
        method: "PUT", body: JSON.stringify({chat_ids: editedChats}),
      })
      await materials.save(saved.id)
      await sources.save(saved.id)
      await knowledge.save(saved.id)
      if (action === "prepare") await api(`/api/meetings/${saved.id}/prepare`, { method: "POST" })
      await refresh()
      if (action !== "drive") void navigate(`/meetings/${saved.id}`)
      return saved.id
    } catch (cause) {
      setError((savedId.current && !initial.id ? t("Meeting saved. ") : "") + (cause instanceof Error ? cause.message : t("Could not save changes.")))
    } finally {
      setBusy(false)
    }
  }

  return <Page workspace={false} className={styles.page}><div className={styles.content}>
    <header className={styles.header}>
      <Link to="/meetings">← {t("Meetings")}</Link>
      <h1>{initial.id ? t("Edit meeting") : t("New meeting")}</h1>
      <p>{t("Add a title and at least one goal. The more context you add, the sharper the hints.")}</p>
    </header>
    <form ref={formRef} onSubmit={event => {
      event.preventDefault()
      const button = event.nativeEvent.submitter
      void save(button instanceof HTMLButtonElement && button.value === "prepare" ? "prepare" : "draft")
    }}><fieldset className={styles.fields} disabled={busy}>
      <fieldset className={styles.section}>
        <legend>{t("Type")}</legend>
        <div className={styles.types}>
          {meetingTypes.map(option => <button key={option} type="button" aria-pressed={type === option} onClick={() => setType(option)}>
            <strong>{t(option)}</strong><small>{t(typeHints[option])}</small>
          </button>)}
        </div>
      </fieldset>
      <label className={styles.field}><span className={styles.label}>{t("Title")}<small aria-hidden="true">{title.length} / 200</small></span>
        <input className={styles.titleInput} aria-label={t("Title")} name="title" maxLength={200} value={title} onChange={event => setTitle(event.target.value)} required />
      </label>
      <ParticipantFields people={people} setPeople={setPeople} contacts={contacts} omitted={imported?.attendeesOmitted} />
      <fieldset className={styles.section}><legend>{t("Date and time")} <small>{t("Optional")}</small></legend>
        <div className={styles.schedule}>
          <input type="date" name="date" aria-label={t("Date")} defaultValue={initial.date} />
          <input type="time" name="time" aria-label={t("Time")} defaultValue={initial.time} />
        </div>
        <p className={styles.hint}>{t("Leave both empty to start the meeting whenever you want from the glasses.")}</p>
      </fieldset>
      <fieldset className={styles.section}><legend>{t("Goals")} <small>{goalCount} / 3</small></legend>
        <div className={styles.goals}>{goals.map((goal, index) => <div key={goal.id} className={styles.goal}>
          <span>{index + 1}</span>
          <input type="text" aria-label={index === 0 ? t("Goals, one to three, one per line") : t("Goal {{number}}", { number: index + 1 })}
            maxLength={1000} value={goal.text} placeholder={t("What you want from this meeting")} onChange={event => {
              const text = event.target.value
              setGoals(previous => previous.map(item => item.id === goal.id ? { ...item, text } : item))
            }} />
          <button type="button" aria-label={t("Remove goal {{number}}", { number: index + 1 })} onClick={() => setGoals(previous => previous.filter(item => item.id !== goal.id))}>×</button>
        </div>)}</div>
        {goals.length < 3 && <button className={styles.addGoal} type="button" onClick={() => setGoals(previous => [...previous, { id: (previous.at(-1)?.id ?? -1) + 1, text: "" }])}>+ {t("Add goal")}</button>}
        <p className={styles.goalHint}>{t("Up to 3 different goals, one per line. The lens tracks them during the call.")}</p>
      </fieldset>
      <label className={styles.field}><span className={styles.label}>{t("Context")}<small aria-hidden="true">{context.length.toLocaleString(i18n.language)} / {(10000).toLocaleString(i18n.language)}</small></span>
        <textarea aria-label={t("Context")} name="context" maxLength={10000} rows={5} value={context} onChange={event => setContext(event.target.value)} />
        <span className={styles.hint}>{t("Background or instructions for the assistant, in your own words.")}</span>
      </label>
      <section className={styles.attachments} aria-labelledby="sources">
        <h2 id="sources">{t("Sources for this meeting")}</h2>
        {contactSources.map(contact => {
          const direct = chats.value?.find(chat => chat.id === contact.telegram_chat_id)
          const linked = [...(contact.emails ?? []), ...(direct ? [chatLabel(direct)] : [])]
          return linked.length > 0 && <p key={contact.id}>{contact.name} · {linked.join(", ")}</p>
        })}
        {chats.value && chats.value.length > 0 && <NotificationOptions title={t("Telegram chats for this meeting")}
          options={chats.value.map(chat => ({id: chat.id, name: chatLabel(chat)}))}
          selected={editedChats ?? chatSelection.value ?? []} onChange={setEditedChats}
          disabled={busy || chatSelection.loading || Boolean(chatSelection.error)} />}
        {(chats.error || chatSelection.error) && <p role="alert">{t(chats.error || chatSelection.error)}
          <button type="button" className={ui.button} onClick={() => { chats.reload(); chatSelection.reload() }}>{t("Retry")}</button></p>}
        <MeetingMaterials materials={materials} knowledge={knowledge} connections={sources.choices}
          saveForHandoff={initial.id ? undefined : () => save("drive")} />
        <div className={styles.sources}><MeetingSources sources={sources} /></div>
      </section>
      {error && <p className={ui.error} role="alert">{error}</p>}
      <div className={styles.footer}>
        <button className={`${ui.button} ${ui.primary}`} type="submit" disabled={knowledge.importing} value="draft">{t("Save draft")}</button>
        <button className={ui.button} type="submit" disabled={knowledge.importing} value="prepare">{t("Prepare me")}</button>
        <Link className={ui.button} to={initial.id ? `/meetings/${initial.id}` : "/meetings"}>{t("Cancel")}</Link>
        <small className={styles.summary}>{[t(type), t("formParticipants", { count: participantCount }), t("formGoals", { count: goalCount }),
          t("formSources", { count: knowledge.ids.length + sources.selected.length + materials.items.length })].join(", ")}</small>
      </div>
    </fieldset></form>
  </div></Page>
}

function ImportedMeetingForm() {
  const { t } = useTranslation()
  const { event, select } = useCalendarDraft()
  const [imported] = useState(event)
  // Consume the one-use selection so leaving the editor also discards the preview.
  useEffect(() => { if (event) select(null) }, [event, select])
  if (!imported) return <Page><p>{t("Select a Google Calendar event to import.")}</p>
    <Link to="/meetings/import">{t("Choose an event")}</Link></Page>
  return <MeetingForm initial={calendarDraftMeeting(imported)} imported={imported} />
}

export function MeetingFormPage() {
  const { t } = useTranslation()
  const { meetingId } = useParams()
  const [search] = useSearchParams()
  const { meetings, people } = useWorkspace()
  const { api } = useAccount()
  const source = meetingId ? null : search.get("from")
  const [nextDraft, setNextDraft] = useState<{ source: string; draft?: NextDraft; error?: string }>()
  const [retry, setRetry] = useState(0)
  useEffect(() => {
    if (!source) return
    const controller = new AbortController()
    api<{ draft: NextDraft }>(`/api/meetings/${encodeURIComponent(source)}/next-meeting-draft`, {
      method: "POST", body: "{}", signal: controller.signal,
    }).then(({ draft }) => { if (!controller.signal.aborted) setNextDraft({ source, draft }) })
      .catch(error => { if (!controller.signal.aborted) setNextDraft({ source, error: String(error) }) })
    return () => controller.abort()
  }, [source, api, retry])

  if (source && (nextDraft?.source !== source || !nextDraft.draft)) {
    return <Page>{nextDraft?.source === source && nextDraft.error
      ? <p role="alert">{nextDraft.error} <button type="button" onClick={() => setRetry(n => n + 1)}>{t("Retry")}</button></p>
      : <LoadingStatus>{t("Loading meeting draft…")}</LoadingStatus>}</Page>
  }
  if (!meetingId && !source && search.get("import") === "google") return <ImportedMeetingForm />
  const draft = source ? nextDraft?.draft : undefined
  const personId = search.get("personId")
  const linkedPerson = personId ? people.find(person => person.id === personId) : undefined
  if (personId && !linkedPerson && !source && !meetingId) return <Page><h1 className={ui.title}>{t("Contact not found")}</h1><Link className={`${ui.button} ${ui.ghost}`} to="/people"><span aria-hidden="true">‹</span>{t("Back to people")}</Link></Page>
  let initial = meetingId ? meetings.find(meeting => meeting.id === meetingId) : {
    ...blankMeeting(), participantIds: linkedPerson ? [linkedPerson.id] : [],
    participants: linkedPerson ? [linkedPerson.name] : uniqueParticipantNames(search.getAll("person")),
  }
  if (draft) {
    const mapped = mapMeeting({ ...draft, id: "", status: "draft", goals: [] }, people)
    const original = meetings.find(meeting => meeting.id === source)
    initial = { ...mapped, goals: draft.goals, date: mapped.date || blankMeeting().date, time: mapped.time || blankMeeting().time,
      participantIds: original?.participantIds ?? mapped.participantIds, participants: original ? participantNames(original) : mapped.participants }
  }
  if (!initial) return <Page><h1 className={ui.title}>{t("Meeting not found")}</h1><Link className={`${ui.button} ${ui.ghost}`} to="/meetings"><span aria-hidden="true">‹</span>{t("Back to meetings")}</Link></Page>
  if (initial.status === "Finished") return <Page><h1 className={ui.title}>{initial.title}</h1><p>{t("This meeting has ended.")}</p><Link to={`/meetings/${initial.id}/report`}>{t("Open report")}</Link></Page>
  return <MeetingForm key={initial.id || source || search.toString()} initial={initial} defaults={draft} />
}

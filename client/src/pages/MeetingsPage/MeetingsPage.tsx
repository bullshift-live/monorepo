import { useTranslation } from "react-i18next"
import { useEffect } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { TelegramSuggestions } from "../../features/telegram/TelegramSuggestions"
import { Page } from "../../components/Page/Page"
import { useWorkspace } from "../../features/workspace/context"
import { dateKey, participantNames, type Meeting } from "../../features/meetings/model"
import styles from "./MeetingsPage.module.css"
import { formatDay } from "../../platform/format-date"

const filters = ["Upcoming", "Past"] as const
type Filter = typeof filters[number] | "Today" | "Unscheduled"

const emptyLabels: Record<Filter, string> = {
  Upcoming: "No upcoming meetings.", Today: "No meetings today.", Past: "No past meetings.", Unscheduled: "No unscheduled meetings.",
}

export function MeetingsPage() {
  const { t, i18n } = useTranslation()
  const [params, setParams] = useSearchParams()
  const view = params.get("view")
  const filter: Filter = view === "Today" || view === "Unscheduled" || view === "Past" ? view : "Upcoming"
  const query = params.get("q") ?? ""
  function updateParam(name: string, value: string) {
    setParams(previous => {
      const next = new URLSearchParams(previous)
      if (value) next.set(name, value)
      else next.delete(name)
      return next
    }, { replace: true })
  }
  function setFilter(value: Filter) { updateParam("view", value === "Upcoming" ? "" : value) }
  const { meetings, refresh } = useWorkspace()
  useEffect(() => {
    function update() {
      if (document.visibilityState === "visible") void refresh().catch(() => {})
    }
    const interval = window.setInterval(update, 60_000)
    document.addEventListener("visibilitychange", update)
    window.addEventListener("focus", update)
    return () => {
      clearInterval(interval)
      document.removeEventListener("visibilitychange", update)
      window.removeEventListener("focus", update)
    }
  }, [refresh])
  const today = dateKey()
  const todaysCalls = meetings.filter(meeting => meeting.date === today && meeting.status !== "Finished").length
  const unscheduled = meetings.filter(meeting => !meeting.date && meeting.status !== "Finished").length
  const tomorrow = dateKey(1)
  const search = query.trim().toLocaleLowerCase(i18n.language)
  const visible = meetings.filter(meeting => {
    if (search && ![meeting.title, ...participantNames(meeting)].some(value => value.toLocaleLowerCase(i18n.language).includes(search))) return false
    if (!meeting.date && meeting.status !== "Finished") return filter === "Unscheduled"
    if (filter === "Unscheduled") return false
    const past = meeting.status === "Finished" || meeting.date < today
    if (filter === "Past") return past
    return !past && (filter !== "Today" || meeting.date === today)
  }).sort((a, b) => {
    const order = (a.date + a.time).localeCompare(b.date + b.time)
    return filter === "Past" ? -order : order
  })
  const groups = new Map<string, Meeting[]>()
  for (const meeting of visible) {
    const group = groups.get(meeting.date)
    if (group) group.push(meeting)
    else groups.set(meeting.date, [meeting])
  }
  function groupTitle(date: string) {
    if (!date) return t("Unscheduled")
    const formatted = formatDay(date, i18n.language)
    const relative = date === today ? t("Today") : date === tomorrow ? t("Tomorrow") : ""
    return relative ? relative + ", " + formatted : formatted
  }

  return <Page workspace={false} className={styles.page}><div className={styles.content}>
    <header className={styles.header}>
      <div><h1>{t("Meetings")}</h1><p>{t("Meetings from Google Calendar and conversations you started on the glasses.")}</p></div>
      <div className={styles.actions}>
        <Link className={styles.button} to="/meetings/import">{t("Import from Google")}</Link>
        <Link className={styles.primary} to="/meetings/new">{t("New meeting")}</Link>
      </div>
    </header>
    <div className={styles.stats}>
      <button type="button" aria-pressed={filter === "Today"} onClick={() => setFilter(filter === "Today" ? "Upcoming" : "Today")}>
        <span>{t("Today")}</span><strong>{t("meetingCalls", { count: todaysCalls })}</strong>
      </button>
      <div><span>{t("Saved conversations")}</span><strong>{meetings.filter(meeting => meeting.status === "Finished").length}</strong></div>
      <button type="button" aria-pressed={filter === "Unscheduled"} onClick={() => setFilter(filter === "Unscheduled" ? "Upcoming" : "Unscheduled")}>
        <span>{t("Unscheduled")}</span><strong>{unscheduled}</strong>
      </button>
    </div>
    <TelegramSuggestions />
    <div className={styles.tools}>
      <div className={styles.filters} role="group" aria-label={t("Filter meetings")}>
        {filters.map(option => <button key={option} type="button" aria-pressed={option === filter} onClick={() => setFilter(option)}>{t(option)}</button>)}
      </div>
      <input type="search" aria-label={t("Search meetings")} placeholder={t("Search by person or topic")} value={query} onChange={event => updateParam("q", event.target.value)} />
    </div>
    {[...groups].map(([date, rows]) => <section key={date} className={styles.group}>
      <h2>{groupTitle(date)}</h2>
      <ul className={styles.list}>{rows.map(meeting => {
        const finished = meeting.status === "Finished"
        const url = `/meetings/${meeting.id}${finished ? "/report" : ""}`
        return <li key={meeting.id} className={styles.meeting}>
          <span className={styles.time}>{meeting.time || "—"}</span>
          <Link className={styles.detail} to={url}>
            <strong>{[...participantNames(meeting), meeting.title].join(", ")}</strong>
            <span>{[meeting.calendarScheduledAt && "Google Calendar", t(meeting.type)].filter(Boolean).join(", ")}</span>
          </Link>
          <span className={finished ? styles.finished : styles.badge}>{t(meeting.status)}</span>
          <Link className={styles.rowAction} to={url}>{finished ? t("Open report") : t("Prepare")}</Link>
        </li>
      })}</ul>
    </section>)}
    {!visible.length && <p role="status" className={styles.empty}>{search ? t("No matching meetings.") : t(emptyLabels[filter])}</p>}
    {!visible.length && !search && filter !== "Unscheduled" && unscheduled > 0 &&
      <div><button type="button" className={styles.button} onClick={() => setFilter("Unscheduled")}>{t("showUnscheduled", { count: unscheduled })}</button></div>}
    <p className={styles.note}>{t("Import upcoming Google Calendar events or create a meeting here. Open the report after a conversation ends.")}</p>
  </div></Page>
}

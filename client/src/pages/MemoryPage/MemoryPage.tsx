import { useCallback, useEffect, useRef, useState, type FormEvent } from "react"
import { Link, useSearchParams } from "react-router-dom"
import { useTranslation } from "react-i18next"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import { useAccount } from "../../features/account/context"
import { useApiResource } from "../../features/account/use-api-resource"
import { useWorkspace } from "../../features/workspace/context"
import { MemoryAnswer } from "./MemoryAnswer"
import { memoryId, type ConversationData, type MemoryThread } from "./memory"
import styles from "./MemoryPage.module.css"
import { formatDay } from "../../platform/format-date"

const threadsPath = "/api/memory/threads"
type Delivery = { question: string; language: "ru" | "en"; request_id: string; person_id?: string }
type ThreadProps = { id: string; threadId: string | null; personId: string | null; saved: (id: string) => void }

function useOnResume(refresh: () => void) {
  useEffect(() => {
    const visible = () => { if (!document.hidden) refresh() }
    const restored = (event: PageTransitionEvent) => { if (event.persisted) refresh() }
    document.addEventListener("visibilitychange", visible)
    window.addEventListener("pageshow", restored)
    return () => {
      document.removeEventListener("visibilitychange", visible)
      window.removeEventListener("pageshow", restored)
    }
  }, [refresh])
}

function Conversation({ id, threadId, personId, saved }: ThreadProps) {
  const { t, i18n } = useTranslation()
  const { api } = useAccount()
  const { people } = useWorkspace()
  const deliveredFirst = useRef(false)
  const path = threadsPath + "/" + encodeURIComponent(id)
  const [data, setData] = useState<ConversationData>()
  const [checkingId, setCheckingId] = useState<string | null>(null)
  const [readFailed, setReadFailed] = useState(false)
  const [revision, setRevision] = useState(0)
  const reading = useRef<AbortController | null>(null)
  const [query, setQuery] = useState("")
  const [pending, setPending] = useState<Delivery>()
  const [failed, setFailed] = useState(false)
  const active = useRef<AbortController | null>(null)
  const messages = useRef<HTMLDivElement>(null)
  const followLatest = useRef(true)
  const scopeMismatch = !!data && !!personId && data.thread.person_id !== personId
  const scope = personId ?? data?.thread.person_id
  const person = people.find(item => item.id === scope)
  const unavailable = (!!threadId && !data) || (!!scope && !person) || scopeMismatch
  const blocked = !!pending || unavailable
  const label = t("Ask your memory")

  const reload = useCallback(() => {
    if (!threadId) return
    reading.current?.abort()
    setData(undefined)
    setReadFailed(false)
    setRevision(n => n + 1)
  }, [threadId])
  const recheck = useCallback((id: string) => {
    reading.current?.abort()
    setCheckingId(id)
    setRevision(n => n + 1)
  }, [])
  useOnResume(reload)
  useEffect(() => {
    if (!threadId) return
    if (deliveredFirst.current && revision === 0) return
    const controller = new AbortController()
    reading.current = controller
    void api<ConversationData>(path, { signal: controller.signal }).then(current => {
      if (controller.signal.aborted) return
      setReadFailed(false)
      setData(current)
      setPending(delivery => current.turns.some(turn => turn.id === delivery?.request_id) ? undefined : delivery)
    }).catch(() => { if (!controller.signal.aborted) setReadFailed(true) }).finally(() => {
      if (!controller.signal.aborted) setCheckingId(null)
    })
    return () => controller.abort()
  }, [api, path, threadId, revision])
  useEffect(() => () => active.current?.abort(), [])
  useEffect(() => {
    const pane = messages.current
    if (pane && followLatest.current && (data || pending)) pane.scrollTop = pane.scrollHeight
  }, [data, pending])

  async function deliver(body: Delivery) {
    if (active.current) return
    const controller = new AbortController()
    active.current = controller
    setPending(body)
    setFailed(false)
    try {
      const response = await api<ConversationData>(path + "/turns", {
        method: "POST", body: JSON.stringify(body), signal: controller.signal,
      })
      if (controller.signal.aborted) return
      reading.current?.abort()
      setCheckingId(null)
      setReadFailed(false)
      if (!threadId) deliveredFirst.current = true
      setData(previous => {
        if (!previous) return response
        const oldTurns = new Map(previous.turns.map(turn => [turn.id, turn]))
        return { ...response, turns: response.turns.map(turn => {
          const old = oldTurns.get(turn.id)
          return old && JSON.stringify(old) === JSON.stringify(turn) ? old : turn
        }) }
      })
      setPending(undefined)
      saved(response.thread.id)
    } catch {
      if (!controller.signal.aborted) setFailed(true)
    } finally { active.current = null }
  }
  function ask(event: FormEvent) {
    event.preventDefault()
    const question = query.trim()
    if (blocked || !question) return
    followLatest.current = true
    setQuery("")
    void deliver({ question, language: i18n.language === "ru" ? "ru" : "en", request_id: memoryId(), ...(scope ? { person_id: scope } : {}) })
  }

  return <section aria-label={label} className={styles.thread}>
    <div ref={messages} className={styles.messages} onScroll={event => {
      const pane = event.currentTarget
      followLatest.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 40
    }}>
      {scope && <p className={styles.scope}>{person ? <Link to={`/people/${encodeURIComponent(person.id)}`}>{person.name}</Link> : t("Contact unavailable")} · <Link to="/memory">{t("Search all memory")}</Link></p>}
      {scopeMismatch ? <p role="alert">{t("Chat unavailable for this contact.")}</p>
        : readFailed ? <p role="alert">{t("Could not load chat.")} <button className={styles.recheck} onClick={reload}>{t("Retry")}</button></p>
        : threadId && !data ? <LoadingStatus>{t("Loading chat…")}</LoadingStatus>
        : !data && !pending ? <h1 className={styles.empty}>{label}</h1>
        : data?.turns.map(turn => <MemoryAnswer key={turn.id} turn={turn} retry={recheck} checking={checkingId === turn.id}/>)}
      {pending && <article className={styles.turn}><p className={styles.question}>{pending.question}</p>
        {failed ? <p role="alert">{t("Could not confirm delivery.")} <button className={styles.recheck} onClick={() => void deliver(pending)}>{t("Retry")}</button></p>
          : <LoadingStatus>{t("Searching workspace records…")}</LoadingStatus>}
      </article>}
    </div>
    <div className={styles.footer}><form onSubmit={ask} className={styles.composer}>
      <input aria-label={label} placeholder={label} value={query} maxLength={2000} disabled={unavailable} onChange={event => setQuery(event.target.value)}/>
      <button aria-label={t("Send question")} disabled={blocked || !query.trim()}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5M5 12l7-7 7 7"/></svg></button>
    </form></div>
  </section>
}

function Chats({ personId }: { personId: string | null }) {
  const { t, i18n } = useTranslation()
  const [params, setParams] = useSearchParams()
  const threadId = params.get("threadId")
  const [showRecent, setShowRecent] = useState(false)
  const [draftId, setDraftId] = useState(memoryId)
  if (threadId === draftId) setDraftId(memoryId())
  const recent = useApiResource<{ threads: MemoryThread[] }>(threadsPath + (personId ? "?person_id=" + encodeURIComponent(personId) : ""))
  useOnResume(recent.reload)
  function pick(id: string | null, replace = false) {
    const next = new URLSearchParams(params)
    if (id) next.set("threadId", id)
    else next.delete("threadId")
    setParams(next, { replace })
    if (!id) setDraftId(memoryId())
    setShowRecent(false)
  }
  return <main className={styles.page}>
    <button className={styles.historyToggle} aria-expanded={showRecent} aria-controls="memory-chats" onClick={() => setShowRecent(!showRecent)}>{t("Chats")}</button>
    <aside id="memory-chats" aria-label={t("Chats")} className={styles.sidebar} data-open={showRecent}>
      <button className={styles.newChat} onClick={() => pick(null)}><svg aria-hidden="true" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><path d="M12 5v14M5 12h14"/></svg> {t("New chat")}</button>
      <h2>{t("Recent chats")}</h2>
      {recent.error ? <p role="alert">{t("Could not load recent chats.")} <button onClick={recent.reload}>{t("Retry")}</button></p>
        : !recent.value ? <LoadingStatus>{t("Loading chats…")}</LoadingStatus>
        : recent.value.threads?.map(item => <button key={item.id} className={styles.chat} aria-current={item.id === threadId ? "page" : undefined} onClick={() => pick(item.id)}>
          <span>{item.title}</span><small>{formatDay(item.updated_at, i18n.language)}</small>
        </button>)}
    </aside>
    <Conversation key={threadId ?? draftId} id={threadId ?? draftId} threadId={threadId} personId={personId}
      saved={id => { recent.reload(); if (!threadId) pick(id, true) }}/>
  </main>
}

export function MemoryPage() {
  const [params] = useSearchParams()
  const { account } = useAccount()
  const personId = params.get("personId")
  return <Chats key={JSON.stringify([account.id, personId])} personId={personId}/>
}

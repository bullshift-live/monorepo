import { useEffect, useEffectEvent, useId, useRef, useState, type RefObject } from "react"
import { LoadingStatus } from "../../components/LoadingStatus/LoadingStatus"
import ui from "../../components/WorkspaceUI/ui.module.css"
import type { TelegramLabels } from "./telegram-locales"
import styles from "./ChatPicker.module.css"

export type Chat = { id: string; title: string; username?: string }
type Props = {
  trigger: RefObject<HTMLButtonElement | null>
  labels: TelegramLabels; chats: Chat[]; initial: string[]; hasMore: boolean; busy?: "load" | "save"; error?: string
  onClose: () => void; onMore: () => void; onSave: (ids: string[]) => void
}

export function ChatPicker({ trigger, labels, chats, initial, hasMore, busy, error, onClose, onMore, onSave }: Props) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = useId()
  const [ids, setIds] = useState(initial)
  const [query, setQuery] = useState("")
  const search = query.trim().toLocaleLowerCase()
  const visible = chats.filter(chat => [chat.title, chat.username && "@" + chat.username]
    .some(value => value?.toLocaleLowerCase().includes(search)))

  const nextPage = useEffectEvent(onMore)
  useEffect(() => {
    if (!search || !hasMore || busy || error) return
    const timer = window.setTimeout(() => nextPage(), 350)
    return () => window.clearTimeout(timer)
  }, [search, hasMore, busy, error, chats])

  useEffect(() => {
    const node = dialog.current
    const opener = trigger.current
    node?.showModal()
    return () => { node?.close(); opener?.focus() }
  }, [trigger])

  return <dialog ref={dialog} className={styles.dialog} aria-labelledby={titleId}
    onCancel={event => { event.preventDefault(); if (busy !== "save") onClose() }}>
    <div className={styles.content}>
      <header className={styles.header}><h2 id={titleId}>{labels.chats}</h2>
        <span aria-live="polite">{labels.selectedCount} {ids.length}</span></header>
      <input type="search" className={ui.control} aria-label={labels.search} placeholder={labels.search}
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className={styles.results}>
        {visible.map(chat => <label className={styles.row} key={chat.id}>
          <span className={styles.name}>{chat.title}</span>
          <input className={styles.check} type="checkbox" checked={ids.includes(chat.id)} disabled={busy === "save"}
            onChange={event => setIds(event.target.checked ? [...ids, chat.id] : ids.filter(id => id !== chat.id))} />
        </label>)}
        {!visible.length && busy !== "load" && <p className={ui.muted}>{labels.noMatches}</p>}
        {busy === "load" && <LoadingStatus>{labels.loadingChats}</LoadingStatus>}
        {hasMore && busy !== "load" && <button type="button" className={ui.button} disabled={!!busy}
          onClick={onMore}>{labels.more}</button>}
      </div>
      {error && <p role="alert">{error}</p>}
      <footer className={styles.actions}>
        <button type="button" className={ui.button} disabled={busy === "save"} onClick={onClose}>{labels.cancel}</button>
        <button type="button" className={styles.save} disabled={busy === "save"} onClick={() => onSave(ids)}>{labels.save}</button>
      </footer>
    </div>
  </dialog>
}

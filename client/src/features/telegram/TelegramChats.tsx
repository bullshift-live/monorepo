import { useTranslation } from "react-i18next"
import { Switch } from "../../components/Switch/Switch"
import { NotificationOptions } from "../../pages/IntegrationsPage/NotificationOptions"
import type { NotificationSettings } from "../../pages/IntegrationsPage/notification-settings"
import { useEffect, useRef, useState } from "react"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../account/context"
import { ApiError } from "../account/request"
import { useApiResource } from "../account/use-api-resource"
import { ChatPicker, type Chat } from "./ChatPicker"
import type { TelegramLabels } from "./telegram-locales"

type Page = { dialogs: Chat[]; next_cursor: string | null }
type DialogResponse = Page | { status: "queued" }
const cacheLifetime = 60_000
type Selection = { chats: Chat[]; original: string[]; cursor: string | null }
const path = "/api/integrations/telegram"

function appendPage(chats: Chat[], page: Page) {
  return [...new Map([...chats, ...page.dialogs].map(chat => [chat.id, chat])).values()]
}

export function TelegramChats({ labels, refreshStatus, settings }: { settings: NotificationSettings; labels: TelegramLabels; refreshStatus: () => void }) {
  const { t } = useTranslation()
  const trigger = useRef<HTMLButtonElement>(null)
  const cache = useRef<{ page: Page; expires: number }>(undefined)
  const pageRequest = useRef<AbortController>(undefined)
  useEffect(() => () => pageRequest.current?.abort(), [])
  const { api } = useAccount()
  const selected = useApiResource<Chat[]>(path + "/selected-chats", undefined, 10000)
  const [editor, setEditor] = useState<Selection>()
  const [busy, setBusy] = useState<"load" | "save">()
  const [grantRefresh, setGrantRefresh] = useState<"loading" | "failed">()
  const [error, setError] = useState<"error" | "refreshed">()

  function close() {
    pageRequest.current?.abort()
    setBusy(undefined)
    setError(undefined)
    setEditor(undefined)
  }

  async function load(selection: Selection) {
    if (!selection.cursor) return
    pageRequest.current?.abort()
    const controller = new AbortController()
    pageRequest.current = controller
    setBusy("load")
    setError(undefined)
    const url = path + "/dialogs?cursor=" + encodeURIComponent(selection.cursor)
    async function poll(delay: number) {
      try {
        const page = await api<DialogResponse>(url, { signal: controller.signal })
        if (controller.signal.aborted) return
        if ("status" in page && page.status === "queued") {
          const timer = window.setTimeout(() => void poll(Math.min(2 * delay, 8000)), delay)
          controller.signal.onabort = () => window.clearTimeout(timer)
          return
        }
        if (!("dialogs" in page)) throw new Error("Invalid Telegram dialog page")
        const chats = appendPage(selection.chats, page)
        cache.current = { page: { dialogs: chats, next_cursor: page.next_cursor }, expires: Date.now() + cacheLifetime }
        setEditor({ ...selection, chats, cursor: page.next_cursor })
      } catch {
        if (controller.signal.aborted) return
        setError("error")
        refreshStatus()
      }
      setBusy(undefined)
    }
    await poll(1500)
  }

  function open() {
    if (!selected.value || grantRefresh) return
    const selection = { original: selected.value.map(chat => chat.id), chats: selected.value, cursor: "start" }
    const cached = cache.current
    if (cached && Date.now() < cached.expires) {
      setEditor({ ...selection, chats: appendPage(selection.chats, cached.page), cursor: cached.page.next_cursor })
      return
    }
    setEditor(selection)
    void load(selection)
  }

  async function refreshGrants() {
    setGrantRefresh("loading")
    try {
      const rows = await api<Chat[]>(path + "/selected-chats")
      selected.commit(() => rows)
      setGrantRefresh(undefined)
    } catch { setGrantRefresh("failed") }
  }

  async function save(ids: string[]) {
    if (!editor || busy === "save") return
    pageRequest.current?.abort()
    setBusy("save")
    setError(undefined)
    try {
      const result = await api<Chat[]>(path + "/selected-chats", {
        method: "PUT", body: JSON.stringify({ chat_ids: ids, expected_chat_ids: editor.original }),
      })
      selected.commit(() => result)
      setEditor(undefined)
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) {
        setEditor(undefined)
        setError("refreshed")
        await refreshGrants()
      } else setError("error")
      refreshStatus()
    } finally { setBusy(undefined) }
  }

  return <section className={ui.stack}>
    <div><h3>{labels.chats}</h3>{selected.value && <p className={ui.muted}>{labels.selectedCount} {selected.value.length}</p>}</div>
    <button ref={trigger} type="button" className={ui.button} disabled={!selected.value || !!grantRefresh}
      onClick={open}>{labels.edit}</button>
    {settings.value && <>
      <Switch label={t("Telegram alerts on glasses")} checked={settings.value.telegramEnabled} disabled={settings.disabled}
        onChange={telegramEnabled => void settings.save({ telegramEnabled })} />
      <label className={ui.field}>{t("Chats for alerts")}
        <select className={ui.control} disabled={settings.disabled} value={settings.value.telegramChatIds == null ? "all" : "selected"}
          onChange={event => void settings.save({ telegramChatIds: event.target.value === "all" ? null : [] })}>
          <option value="all">{t("All allowed chats")}</option><option value="selected">{t("Choose chats")}</option>
        </select>
      </label>
      {settings.value.telegramChatIds && selected.value && <NotificationOptions title={t("Chats for alerts")}
        options={selected.value.map(chat => ({ id: chat.id, name: chat.title }))}
        selected={settings.value.telegramChatIds.filter(id => selected.value?.some(chat => chat.id === id))}
        disabled={settings.disabled} onChange={telegramChatIds => void settings.save({ telegramChatIds })} />}
    </>}
    {editor && <ChatPicker trigger={trigger} labels={labels} initial={editor.original} chats={editor.chats} hasMore={!!editor.cursor}
      busy={busy} error={error && labels[error]} onMore={() => void load(editor)} onSave={ids => void save(ids)}
      onClose={close} />}
    {!editor && error && <p role="alert">{labels[error]}</p>}
    {grantRefresh === "failed" && <p role="alert">{labels.error} <button className={ui.button} onClick={() => void refreshGrants()}>{labels.retry}</button></p>}
    {selected.error && <p role="alert">{labels.error} <button className={ui.button}
      onClick={() => { selected.reload(); refreshStatus() }}>{labels.retry}</button></p>}
  </section>
}

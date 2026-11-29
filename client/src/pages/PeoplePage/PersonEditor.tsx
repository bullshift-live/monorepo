import { chatLabel, useSelectedChats } from "../../features/telegram/use-selected-chats"
import { useState, type SubmitEvent } from "react"
import { useTranslation } from "react-i18next"
import ui from "../../components/WorkspaceUI/ui.module.css"
import { useAccount } from "../../features/account/context"
import { useWorkspace, type Person } from "../../features/workspace/context"
import styles from "./PeoplePage.module.css"

export function PersonEditor({ initial, onSaved }: { initial?: Person; onSaved: (id: string) => void }) {
  const { t } = useTranslation()
  const { api } = useAccount()
  const { refresh } = useWorkspace()
  const [telegram, setTelegram] = useState(initial?.telegram_chat_id ?? "")
  const chats = useSelectedChats()
  const direct = chats.value?.filter(chat => /^[1-9]\d*$/.test(chat.id)) ?? []
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [savedId, setSavedId] = useState<string>()
  async function save(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy) return
    const fields = new FormData(event.currentTarget)
    setBusy(true)
    setError("")
    try {
      let id = savedId
      if (!id) {
        const name = fields.get("name")
        const notes = fields.get("notes")
        const emails = fields.get("emails")
        if (typeof name !== "string" || typeof notes !== "string" || typeof emails !== "string") return
        const saved = await api<Person>(initial ? `/api/people/${initial.id}` : "/api/people", {
          method: initial ? "PATCH" : "POST",
          body: JSON.stringify({ name: name.trim(), notes: notes.trim(),
            ...(emails !== (initial?.emails ?? []).join(", ") && { emails: emails.split(",").map(email => email.trim()).filter(Boolean) }),
            ...(telegram !== (initial?.telegram_chat_id ?? "") && { telegram_chat_id: telegram || null }),
          }),
        })
        id = saved.id
        setSavedId(id)
      }
      await refresh()
      onSaved(id)
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Could not save contact")
    } finally {
      setBusy(false)
    }
  }
  return <form onSubmit={event => void save(event)} className={styles.editor}>
    <label className={ui.field}>{t("Name")}<input className={ui.control} name="name" readOnly={Boolean(savedId) || busy} defaultValue={initial?.name} required maxLength={200} /></label>
    <label className={ui.field}>{t("Email addresses")}<input className={ui.control} type="email" multiple name="emails"
      defaultValue={initial?.emails?.join(", ")} readOnly={Boolean(savedId) || busy} /></label>
    {(direct.length > 0 || initial?.telegram_chat_id) && <label className={ui.field}>{t("Telegram direct chat")}
      <select className={ui.control} name="telegram" value={telegram} onChange={event => setTelegram(event.target.value)} disabled={Boolean(savedId) || busy}>
        <option value="">{t("No linked chat")}</option>
        {initial?.telegram_chat_id && !direct.some(chat => chat.id === initial.telegram_chat_id) &&
          <option value={initial.telegram_chat_id}>{initial.telegram_chat_id}</option>}
        {direct.map(chat => <option key={chat.id} value={chat.id}>{chatLabel(chat)}</option>)}
      </select></label>}
    {chats.error && <p role="alert">{t(chats.error)} <button type="button" onClick={chats.reload}>{t("Retry")}</button></p>}
    <label className={ui.field}>{t("Notes")}<textarea className={ui.control} name="notes" readOnly={Boolean(savedId) || busy} defaultValue={initial?.notes} maxLength={10000} /></label>
    {error && <p role="alert">{savedId && t("Contact saved. ")}{t(error)}</p>}
    <button className={`${ui.button} ${ui.primary}`} disabled={busy}>{savedId ? t("Retry") : t("Save contact")}</button>
  </form>
}

import { useEffect, useState } from "react"
import { useTranslation } from "react-i18next"
import { readerLines, readerPageRows } from "../../platform/even-hub/layout"
import type { GlassesInput } from "../../platform/even-hub/glasses-page"
import type { LiveEvent } from "./use-live-session"
import { categoryLabels } from "./meeting-timeline"

type Hint = LiveEvent & { text: string }
type Reading = { kind: "reader"; hint: Hint; page: number; newestAtOpen: number }
type History = { kind: "history"; hints: Hint[]; index: number }

export function useHintReader(hints: Hint[], dismissed: Set<number | undefined>, canPresent: boolean) {
  const { t } = useTranslation()
  const [screen, setScreen] = useState<Reading | History>()
  const [expired, setExpired] = useState<number>()
  const latest = hints.at(-1)
  const id = latest?.event_id
  const preview = canPresent && !screen && latest && id !== expired && !dismissed.has(id) ? latest : undefined
  const previewId = preview?.event_id
  useEffect(() => {
    if (previewId === undefined) return
    const timer = setTimeout(() => setExpired(previewId), 10000)
    return () => clearTimeout(timer)
  }, [previewId])
  const lines = screen?.kind === "reader" ? readerLines(screen.hint.text) : []
  const pages = Math.ceil(lines.length / readerPageRows)
  const open = (hint: Hint) => {
    setScreen({kind: "reader", hint, page: 0, newestAtOpen: latest?.event_id ?? hint.event_id})
    if (hint.event_id === previewId) setExpired(previewId)
  }
  const close = () => setScreen(undefined)

  function handle(input: GlassesInput) {
    if (!screen) return false
    if (input === "double-tap") close()
    if (input === "tap" && screen.kind === "history") open(screen.hints[screen.index])
    if (input === "up" || input === "down") {
      const step = input === "down" ? 1 : -1
      setScreen(current => {
        if (current?.kind === "reader") {
          return { ...current, page: Math.max(0, Math.min(pages - 1, current.page + step)) }
        }
        if (current?.kind === "history") {
          return { ...current, index: Math.max(0, Math.min(current.hints.length - 1, current.index + step)) }
        }
        return current
      })
    }
    return true
  }

  const newer = screen?.kind === "reader" ? hints.filter(h => h.event_id > screen.newestAtOpen).length : 0
  const display = screen?.kind === "reader" ? {
    view: "reader" as const, heading: t(categoryLabels[screen.hint.hint?.type ?? ""] ?? "HINT"),
    body: lines.slice(screen.page * readerPageRows, (screen.page + 1) * readerPageRows).join("\n"),
    participant: [`${screen.page + 1}/${pages}`, newer ? "+" + newer : ""].filter(Boolean).join(" · "),
    footer: t("Swipe to read · Double tap to return"),
  } : screen?.kind === "history" ? {
    view: "menu" as const, heading: t("Hint history"), participant: "",
    nativeList: {name:"hint-history" as const, title:t("Hint history"), rows:screen.hints.map(h => ({id:String(h.event_id), label:h.text}))},
    body: screen.hints.map((h, i) => (i === screen.index ? "> " : "") + h.text.replace(/\s+/g, " ")).join("\n"),
    footer: t("Tap to open · Double tap to exit"),
  } : undefined
  return { preview, display, handle, close, open, hidePreview: () => setExpired(previewId),
    selectHistory(id: string) {
      const hint = screen?.kind === "history" && screen.hints.find(h => String(h.event_id) === id)
      if (hint) open(hint)
    },
    history() { if (hints.length) setScreen({kind: "history", hints: hints.slice().reverse(), index: 0}) } }
}

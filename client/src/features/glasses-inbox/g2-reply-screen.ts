import type { TFunction } from "i18next"
import {inboxActions, inboxRowId, previewPageRows, serviceName, replyNavigation, type Replies} from "./g2-replies"
import type { NativeListModel } from "../../platform/even-hub/native-list"
import type { LensView } from "../../platform/even-hub/lens-frame"
import { fitLensLine, hintTextWidth, readerPageRows } from "../../platform/even-hub/layout"

export function replyScreen(state: ReturnType<Replies["snapshot"]>, heading: string, t: TFunction, home = false) {
  const item = state.items[0]
  if (!item) return
  const screen = (view: LensView, heading: string, body: string, footer = "", participant = "", quote?: string, nativeList?: NativeListModel) =>
    ({ view, heading, body, footer, participant, quote, nativeList })
  const list = (name: NativeListModel["name"], title: string, labels: string[], preview?: string): NativeListModel => ({
    name, title, preview, rows: inboxActions(state).map((action, index) => ({id:inboxRowId(state, action), label:labels[index]})),
  })
  const provider = serviceName[item.service ?? "telegram"]
  const mailTitle = item.subject?.trim() ? "Gmail - " + item.subject.trim() : "Gmail"
  const preview = item.subject || item.text
  const gestures = state.items.length === 1
    ? t(home ? "Tap to open · Double tap to exit" : "Tap to open")
    : home ? t("Swipe · Tap to open · Double tap to exit") : t("Swipe for messages · Tap to open")
  switch (state.stage) {
    case "deferred": return
    case "carousel":
      return screen("reader", provider + " · " + item.name, preview, gestures, t("{{count}} msg",{count:state.items.length}))
    case "card":
      if (home) return screen("reader",provider + " · " + item.name,preview,gestures,t("{{count}} msg",{count:state.items.length}))
      return screen("notification", heading, [
        fitLensLine(provider + " · " + item.name, 496), fitLensLine(preview, 496, hintTextWidth), t("Press to reply"),
      ].join("\n"), "", item.name)
    case "mail-menu": {
      const labels = inboxActions(state).map(action => t(action))
      return screen("menu", mailTitle, labels.map((label,i) => (i === state.selected ? "> " : "") + label).join("\n"),
        state.mail?.summarizing ? t("Preparing summary…") : "", "", undefined, list("mail-actions", mailTitle, labels))
    }
    case "reading": {
      const exit = t("Double tap · Main menu")
      if (state.mail?.loading) {
        return screen("reader", mailTitle, t("Loading full message…"), exit)
      }
      if (state.mail?.failed === "unavailable") {
        return screen("reader", mailTitle, t("Message no longer available"), t("Tap for unread messages") + "\n" + exit)
      }
      if (state.mail?.failed) {
        const start = state.page * previewPageRows
        const preview = state.lines.slice(start, start + previewPageRows).join("\n").trim()
        const reason = state.mail.failed === "service" ? t("Gmail unavailable") : t("Full text unavailable")
        return screen("reader", mailTitle, reason + "\n" + (preview || t("No preview available")), t("Tap to load full text") + "\n" + exit,
          preview ? t("Preview") : "")
      }
      const start = state.page * readerPageRows
      return screen("reader", state.mail ? mailTitle : item.subject || item.name, state.lines.slice(start, start + readerPageRows).join("\n"),
        state.mail ? t("Swipe to read · Tap for actions") : t("Swipe to read · Tap for replies"), (state.mail?.showingSummary ? t("Summary") + " · " : "") + (state.page + 1) + "/" + Math.ceil(state.lines.length / readerPageRows))
    }
    case "choose": {
      const labels = state.options.map(option => {
        if (option.action === "loading") return t("Preparing replies…")
        if (option.action === "reload") return t("Reload replies")
        return option.payload ? option.text : t("Skip message")
      })
      labels.push(...replyNavigation.map(action => t(home && action === "Back to meeting" ? "Back to meetings" : action)))
      return screen("replies", t("Reply to {{name}}", {name:item.name}), labels.map((label, i) =>
        (i === state.selected ? "> " : "") + label.replace(/\s+/g," ")).join("\n"), "", (state.selected + 1) + "/" + labels.length, item.text, list("reply-options", t("Reply to {{name}}", {name:item.name}), labels, item.text))
    }
    default: {
      const titles = {pending:"Queued for {{name}}", error:"Delivery unconfirmed"}
      const footer = state.stage === "pending" ? t("Tap to send · Auto in 5 s · Swipe down to undo")
        : state.stage === "error" ? home ? t("Tap to retry · Swipe to go back") : t("Press to retry · Swipe for meeting") : ""
      const option = state.options[state.selected]
      const title = option.payload ? titles[state.stage] : "Could not skip message"
      return screen("reply-status", t(title, {name:item.name}), option.payload ? option.text : item.text, footer, "", option.payload ? item.recipient || item.text : undefined)
    }
  }
}

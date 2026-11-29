import { fitLensLine, fitLensText, hintTextWidth, homeNoticeWidth, lensTextWidth } from "./layout.ts"

import type { NativeListModel } from "./native-list"

export type LensView = "hint-preview" | "message" | "home" | "menu" | "listening" | "hint" | "offline" | "notification" | "replies" | "reply-status" | "reader" | "inbox-empty"

export function lensScreen(heading: string, body: string, footer = "") {
  return { heading, body, footer }
}

export type LensScreen = ReturnType<typeof lensScreen> & { nativeList?: NativeListModel; fullHint?: string; quote?: string; notice?: string }

function box(name: string, x: number, y: number, width: number, height: number, content: string, padding = 0, outlined = false, measure = lensTextWidth) {
  const border = outlined ? 2 : 0
  const inset = 2 * (padding + border)
  const rows = Math.max(1, Math.floor((height - inset) / 27))
  return {
    containerName: name, xPosition: x, yPosition: y, width, height, paddingLength: padding,
    borderWidth: border, borderRadius: outlined ? 8 : 0, borderColor: outlined ? 15 : 0,
    content: fitLensText(content, rows, width - inset, measure),
  }
}

// Native G2 firmware controls font and phosphor color. Each text box is
// positioned in the same 576 × 288 coordinate space as the lens artwork.
export function lensFrame({ heading, body, footer, fullHint, quote, notice }: LensScreen, view: LensView, participant = "") {
  const showPerson = participant && (view === "hint-preview" || view === "hint" || view === "listening" || view === "offline" || view === "replies" || view === "notification" || view === "reader")
  const width = 528
  const headingWidth = lensTextWidth(heading.replace(/\s+/g, " ").trim())
  const personWidth = lensTextWidth(participant)
  const inboxHeader = view === "replies" || view === "notification" || view === "reader"
  const stack = !inboxHeader && showPerson && headingWidth + 16 + personWidth > width
  const noticeWidth = notice !== undefined ? homeNoticeWidth : 0
  const titleWidth = notice !== undefined ? width - noticeWidth - 8 : inboxHeader ? width - Math.min(personWidth, 152) - 16 : showPerson && !stack ? Math.max(1, headingWidth) : width
  const headingRows = view === "message" ? fitLensText(heading, body || footer ? 2 : 8, titleWidth).split("\n").length : 1
  const headingHeight = headingRows * 27 + 3
  const titleMeasure = notice !== undefined ? hintTextWidth : lensTextWidth
  const boxes = [box("heading", 24, 20, titleWidth, headingHeight, headingRows === 1 ? fitLensLine(heading, titleWidth, titleMeasure) : heading, 0, false, titleMeasure)]
  if (notice) boxes.push(box("arrival", 552 - noticeWidth, 20, noticeWidth, 30, notice, 0, false, hintTextWidth))
  if (showPerson) {
    const labelWidth = inboxHeader ? Math.min(personWidth,152) : stack ? width : personWidth
    boxes.push(box("participant", stack ? 24 : 552 - labelWidth, stack ? 51 : 20, labelWidth, 30, fitLensLine(participant, labelWidth)))
  }

  if (view === "menu" || view === "home" || view === "replies") {
    const capacity = quote ? 3 : 4
    const options = body.split("\n")
    const active = options.findIndex(option => option.startsWith("> "))
    const first = Math.max(0, active - capacity + 1)
    const items = options.slice(first, first + capacity)
    const compact = items.length > 3
    const pitch = view === "replies" ? 56 : compact ? 42 : 54
    const top = quote ? 114 : view === "menu" && items.length === 2 ? 92 : 62
    items.forEach((line, index) => {
      const selected = line.startsWith("> ")
      const label = selected ? line.slice(2) : line
      const height = view === "replies" ? 50 : compact ? 40 : 48
      boxes.push(box(`option${index + 1}`, 24, top + index * pitch, 528, height, fitLensLine(label, 508), compact ? 4 : 8, selected))
    })
  } else if (view === "reader") {
    boxes.push(box("message", 24, 60, width, 164, body, 0, false, hintTextWidth))
  } else if (view === "notification") {
    boxes.push(box("notification", 24, 152, 528, 112, body, 12, true, hintTextWidth))
  } else if (view === "reply-status") {
    boxes.push(box("reply", 24, quote ? 118 : 84, 528, quote ? 104 : 132, body, 8, true, hintTextWidth))
  } else if (view === "hint-preview") {
    boxes.push(box("hint", 24, 150, 528, 80, body, 8, true, hintTextWidth))
  } else if (view === "hint") {
    // Keep short hints at the lower edge. Longer text gets the space above
    // the card while retaining the recording indicator.
    const lines = fitLensText(fullHint ?? body, stack ? 5 : 7, 500, hintTextWidth).split("\n").length
    const height = Math.max(124, lines * 27 + 28)
    boxes.push(box("hint", 24, (lines > 6 ? 268 : 264) - height, 528, height, body, 12, true, hintTextWidth))
  } else if (view === "offline") {
    boxes.push(box("notice", 24, 154, 528, 76, body))
  } else if (view !== "listening" && body) {
    const top = Math.max(70, 20 + headingHeight + 8)
    boxes.push(box("body", 24, top, 528, (footer ? 225 : 264) - top, body))
  }
  if (quote) boxes.push(box("quote", 24, 56, width, 54, quote, 0, false, hintTextWidth))
  if (footer && view !== "hint") {
    boxes.push(box("footer", 24, 230, 528, 55, footer))
  }
  // The simulator also scrolls the first native text object on a swipe.
  // Put the event recipient first in SDK order, independently of its position.
  if (view === "inbox-empty") boxes.push(box("gesture", 0, 0, 24, 28, ""))
  const target = view === "inbox-empty" ? "gesture" : view === "reader" ? "message" : "option1"
  const inputIndex = boxes.findIndex(box => box.containerName === target)
  if (inputIndex > 0) [boxes[0], boxes[inputIndex]] = [boxes[inputIndex], boxes[0]]
  return boxes.map((item, index) => ({ ...item, containerID: index + 1, isEventCapture: index === 0 ? 1 : 0 }))
}

import type { Replies } from "./g2-replies"
import type { GlassesInput } from "../../platform/even-hub/glasses-page"

export function handleReplyInput(replies: Replies, input: GlassesInput, home: boolean, exit: () => void) {
  if (input !== "tap" && input !== "down" && input !== "up") return false
  const step = input === "up" ? -1 : 1
  const stage = replies.snapshot().stage
  switch (stage) {
    case "card":
    case "carousel":
      if (!home && stage === "card" && input !== "tap") return false
      if (input === "tap") replies.open()
      else replies.switchMessage(step)
      break
    case "mail-menu":
      replies.mailMenu(input === "tap" ? undefined : step)
      break
    case "reading":
      if (input === "tap") replies.finishReading()
      else replies.turnPage(step)
      break
    case "choose":
      if (input === "tap") {
        replies.choose()
        if (home && replies.snapshot().stage === "deferred") exit()
      } else replies.move(step)
      break
    case "pending":
      if (input === "tap") replies.confirm()
      else if (input === "down") replies.undo()
      break
    case "error":
      if (input === "tap") replies.retry()
      else { replies.deferError(); exit() }
      break
    case "deferred": return false
  }
  return true
}

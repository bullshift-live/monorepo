import assert from "node:assert/strict"
import test from "node:test"
import { lensFrame, lensScreen } from "../src/platform/even-hub/lens-frame.ts"
import { fitLensLine, fitLensText, formatLensScreen } from "../src/platform/even-hub/layout.ts"

test("wraps at word boundaries, preserves blank lines and splits long words", () => {
  const token = "Ж".repeat(80)
  const lines = fitLensText("Goals\r\n\r\n" + token).split("\n")
  assert.deepEqual(lines.slice(0, 2), ["Goals", ""])
  assert.equal(lines.slice(2).join(""), token)
  assert.ok(lines.slice(2).every(line => [...line].length <= 29))
  const sentence = Array(15).fill("meeting").join(" ")
  assert.equal(fitLensText(sentence).split("\n").join(" "), sentence)
})

test("bounds row count and SDK bytes and keeps overflow on the last row", () => {
  for (const glyph of ["i", "Ш", "界", "👩🏽‍💻", "у\u0301"]) {
    const result = fitLensText(glyph.repeat(1500))
    assert.equal(result.split("\n").length, 10)
    assert.ok(result.endsWith("…"))
    assert.ok(Buffer.byteLength(result) <= 999)
    assert.ok(result.replaceAll("\n", "").slice(0, -1).split(glyph).every(part => !part))
    assert.equal(fitLensText(result), result)
  }
})

test("retains the selected meeting title prefix and reserves the action footer", () => {
  const selected = fitLensLine("> 14:30 " + "Ш".repeat(180))
  assert.match(selected, /^> 14:30 Ш+…$/)
  const list = formatLensScreen("TODAY · 9/12", [selected, selected, selected, selected].join("\n"), "Swipe to move · Press to select")
  assert.equal(list.split("\n").filter(line => line === selected).length, 4)
  const action = "Press to record again"
  const hint = formatLensScreen("PAUSED · 01:00\nAsk", "Long meeting hint ".repeat(90), action)
  assert.equal(hint.split("\n").length, 10)
  assert.ok(hint.endsWith("…\n\n" + action))
  assert.equal(fitLensText(hint), hint)
})

test("positions a selected item in a bounded G2 menu and keeps one gesture recipient", () => {
  const items = ["First", "Second", "Third", "Fourth", "> Fifth", "Sixth"]
  const screen = lensScreen("Today", items.join("\n"), "Swipe to move")
  const frame = lensFrame(screen, "home")
  assert.deepEqual(frame.filter(box => box.containerName.startsWith("option")).map(box => box.content), items.slice(1, 4).concat("Fifth"))
  assert.equal(frame.filter(box => box.isEventCapture).length, 1)
  assert.equal(frame.find(box => box.content === "Fifth").borderWidth, 2)
  assert.ok(frame.every(box => box.yPosition + box.height <= 288))
})

test("keeps blank lines inside hints and positions the participant beside the recording timer", () => {
  const screen = lensScreen("Listening · REC 01:20", "Ask\n\nWhen is renewal due?", "Press to pause")
  const frame = lensFrame(screen, "hint", "Sam Lee")
  const card = frame.find(box => box.containerName === "hint")
  assert.equal(card.content, screen.body)
  assert.equal(card.yPosition, 140)
  assert.equal(card.borderWidth, 2)
  assert.ok(frame[0].xPosition + frame[0].width < frame[1].xPosition)
  assert.ok(frame[1].xPosition + frame[1].width <= 552)
  const quiet = lensFrame(screen, "listening", "Sam Lee")
  assert.deepEqual(quiet.map(box => box.containerName), ["heading", "participant", "footer"])
})

test("long status and participant share two rows above the hint card", () => {
  const title = "Warranty review"
  const screen = lensScreen("Paused · 12:34 · Fact check", "An extended answer ".repeat(45))
  const [heading, participant, hint] = lensFrame(screen, "hint", title)
  assert.equal(heading.content, screen.heading)
  assert.equal(participant.content, title)
  assert.ok(heading.yPosition + heading.height <= participant.yPosition)
  assert.ok(participant.yPosition + participant.height <= hint.yPosition)
  assert.ok(hint.yPosition + hint.height <= 288)
})

test("revealing successive words preserves the final hint card geometry", () => {
  const fullHint = "The contract sets a forty-seven month warranty. ".repeat(4).trim()
  const card = body => lensFrame({ ...lensScreen("Listening · REC 00:12", body), fullHint }, "hint", "Sam")
    .find(box => box.containerName === "hint")
  const final = card(fullHint)
  for (const prefix of ["The", "The contract sets", "The contract sets a forty-seven month warranty."]) {
    const frame = card(prefix)
    assert.equal(frame.yPosition, final.yPosition)
    assert.equal(frame.height, final.height)
    assert.equal(frame.content.replaceAll("\n", " "), prefix)
  }
})

test("G2 Drive hint uses the card width and leaves the meeting counter outside the swipe target", () => {
  const text = "По документам резерв поставки составляет 83 дня (код «Фонарик-946»), а не 9 дней."
  const hint = lensFrame(lensScreen("Идёт запись 00:34", text), "hint").find(box => box.containerName === "hint")
  assert.ok(hint.content.split("\n")[0].includes("составляет"))
  assert.equal(hint.content.replaceAll("\n", " "), text)
  for (const view of ["home", "menu", "replies"]) for (const selected of [3, 4, 3]) {
    const options = Array.from({ length: 5 }, (_, i) => (i === selected ? "> " : "") + "Встреча " + i)
    const frame = lensFrame(lensScreen("Сегодня · " + (selected + 1) + "/5", options.join("\n")), view, "4/5")
    assert.equal(frame.find(box => box.containerName === "heading").isEventCapture, 0)
    assert.equal(frame[0].containerName, "option1")
    assert.equal(frame.filter(box => box.isEventCapture).length, 1)
    assert.match(frame.find(box => box.isEventCapture).containerName, /^option/)
  }
})

test("Telegram lens frames keep long sender names, Cyrillic replies and counters inside the canvas", () => {
  const name = "Александра Константиновна ".repeat(5)
  for (const view of ["notification","replies","reply-status"]) {
    const frame = lensFrame({heading:name,body:"> " + name + "\n" + name,footer:""},view,name)
    for (const box of frame) {
      assert.ok(box.xPosition >= 0 && box.xPosition + box.width <= 576)
      assert.ok(box.yPosition >= 0 && box.yPosition + box.height <= 288)
    }
    const header = frame.find(box => box.containerName === "heading")
    const counter = frame.find(box => box.containerName === "participant")
    if (counter) assert.ok(header.xPosition + header.width <= counter.xPosition)
  }
})

test("swiping an empty Telegram inbox targets an empty native container", () => {
  const frame = lensFrame(lensScreen("Telegram", "No unread messages", "Double tap · Back to meetings"), "inbox-empty")
  assert.equal(frame[0].isEventCapture, 1)
  assert.equal(frame[0].content, "")
  assert.equal(frame.find(box => box.containerName === "heading").isEventCapture, 0)
})

test("the Russian home notification and counter fit side by side, including the pulse", () => {
  const header = "Сегодня · 12/12"
  const frames = ["Новое в Telegram ●","Новое в Telegram"].map(notice =>
    lensFrame({...lensScreen(header,"> Встреча"),notice},"home"))
  for (const [index,frame] of frames.entries()) {
    const title = frame.find(box=>box.containerName==="heading")
    const badge = frame.find(box=>box.containerName==="arrival")
    assert.equal(title.content,header)
    assert.equal(badge.content,index ? "Новое в Telegram" : "Новое в Telegram ●")
    assert.ok(title.xPosition+title.width<=badge.xPosition)
    assert.equal(badge.xPosition+badge.width,552)
  }
  const geometry = frame => frame.map(box => ({...box, content:""}))
  assert.deepEqual(geometry(frames[0]),geometry(frames[1]))
})

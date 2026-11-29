import { expect, test } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

const people = [{ id: "a", name: "Alex", notes: "" }, { id: "b", name: "Blair", notes: "" }]
const meeting = { id: "meeting", title: "Terms", type: "negotiation", person_ids: ["a", "b"], goals: [],
  instructions: "", scheduled_at: null, status: "ended" }
const report = { summary: "Discussion", commitments: [], disputed_points: [], goal_statuses: [],
  important_moments: [], follow_up_draft: "" }
const proposals = people.map((person, index) => ({ person_id: person.id, person_name: person.name,
  evidence: [{ event_id: 201, segment_index: index, transcript: ["Send us the figures.", "Confirm by Friday."][index] }],
  text: ["Requested figures before deciding.", "Asked for a decision by Friday."][index], stale: false }))
const path = "/api/meetings/meeting/report"

test("reviews each note independently, retries a lost response and reconciles a conflicting save", async ({ page }) => {
  const saved = new Map<string, string>()
  const writes: unknown[] = []
  let attempts = 0
  let confirmed = false
  const job = () => ({ report_status: "ready", report: { ...report, participant_observations: proposals },
    saved_behavior_notes: [...saved].map(([person_id, text]) => ({ person_id, text })),
    confirmed_at: confirmed ? "2026-11-25" : null })
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint !== path) return
    if (route.request().method() === "GET") return route.fulfill({ json: job() })
    const body = route.request().postDataJSON()
    writes.push(body)
    if (body.confirm) confirmed = true
    if (body.save_participant_observation) {
      const { person_id, text } = body.save_participant_observation
      if (person_id === "b") {
        saved.set(person_id, "Saved elsewhere")
        return route.fulfill({ status: 409, json: { message: "A different note was already saved." } })
      }
      saved.set(person_id, text)
      if (++attempts === 1) return route.abort()
    }
    return route.fulfill({ json: job() })
  })
  await page.goto("/#/meetings/meeting/report")
  const a = page.getByRole("article", { name: "Alex" })
  const b = page.getByRole("article", { name: "Blair" })
  await expect(a.getByText(proposals[0].evidence[0].transcript)).toBeVisible()
  await a.getByRole("textbox").fill("Requested a cost breakdown.")
  await b.getByRole("textbox").fill("Asked to reply Friday.")
  await expect(a.getByRole("button")).toBeDisabled()
  await page.getByRole("button", { name: "Review and confirm" }).click()
  await expect(page.getByText("Report confirmed.")).toBeVisible()
  expect(writes).toHaveLength(1)
  expect(writes[0]).not.toHaveProperty("save_participant_observation")
  expect(saved.size).toBe(0)
  await a.getByRole("checkbox").check()
  await a.getByRole("button").click()
  await expect(a.getByRole("alert")).toBeVisible()
  await expect(b.getByRole("button")).toBeDisabled()
  await a.getByRole("button").click()
  await expect(a.getByText("Saved to contact notes")).toBeVisible()
  expect(writes.slice(1)).toEqual(Array(2).fill({ save_participant_observation: { person_id: "a", text: "Requested a cost breakdown." } }))
  await a.getByText("Original suggestion").click()
  await expect(a.getByText(proposals[0].text)).toBeVisible()
  await expect(b.getByRole("textbox")).toHaveValue("Asked to reply Friday.")
  await b.getByRole("checkbox").check()
  await b.getByRole("button").click()
  await expect(b.getByRole("alert")).toHaveText("A different note was already saved.")
  await expect(b.getByText("Saved elsewhere")).toBeVisible()
  await page.reload()
  await expect(a.getByText("Requested a cost breakdown.")).toBeVisible()
  await expect(b.getByText("Saved elsewhere")).toBeVisible()
})

test("corrects a retained segment after generation and reloads its invalidated observation", async ({ page }) => {
  let corrected = false
  let confirmations = 0
  const speaker_ref = { event_id: 201, segment_index: 1 }
  let savedCommitments: unknown
  const exhaustedPage = Array.from({ length: 200 }, (_, index) => ({ event_id: index + 1, type: "status" }))
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint === path) {
      if (route.request().method() === "PATCH") {
        savedCommitments = route.request().postDataJSON().commitments
        confirmations++
      }
      return route.fulfill({ json: { report_status: "ready", report: { ...report, commitments: [{
        what: "Share figures", who: corrected ? "Blair" : "Alex", event_ids: [201], due_date: null, speaker_ref,
      }], participant_observations: [
        { ...proposals[0], evidence: [{ ...proposals[0].evidence[0], segment_index: 1 }], stale: corrected },
      ] }, saved_behavior_notes: [], confirmed_at: confirmations ? "2026-11-25" : null } })
    }
    if (endpoint.endsWith("/report/sessions")) return route.fulfill({ json: { sessions: [{ session_id: "session", created_at: "2026-11-25" }] } })
    if (endpoint.endsWith("/events")) return route.fulfill({ json: route.request().url().endsWith("?after=0") ? exhaustedPage : [
      { type: "transcript.final", event_id: 201, segments: [
        { speaker: "user", transcript: "Shall we proceed?" },
        { speaker: "other", person_id: corrected ? "b" : "a", person_name: corrected ? "Blair" : "Alex", transcript: "Send us the figures." },
      ] },
    ] })
    if (endpoint.endsWith("/speaker-labels")) {
      expect(route.request().postDataJSON()).toEqual({ event_id: 201, segment_index: 1, person_id: "b", expected_person_id: "a" })
      corrected = true
      return route.fulfill({ json: {} })
    }
  })
  await page.goto("/#/meetings/meeting/report")
  const a = page.getByRole("article", { name: "Alex" })
  await a.getByRole("checkbox").check()
  await page.getByLabel("What", { exact: true }).fill("Share revised figures")
  await page.getByText("Review transcript speakers").click()
  await page.getByLabel("Assign speaker").selectOption("b")
  await page.getByRole("button", { name: "Apply to this segment" }).click()
  await expect(page.getByLabel("Assign speaker")).toHaveValue("b")
  await expect(a.getByText("Speaker evidence is no longer valid.", { exact: false })).toBeVisible()
  await expect(a.getByRole("button")).toHaveCount(0)
  await expect(page.getByLabel("Who", { exact: true })).toHaveValue("Blair")
  await expect(page.getByLabel("What", { exact: true })).toHaveValue("Share revised figures")
  await page.getByRole("button", { name: "Review and confirm" }).click()
  await expect(page.getByText("Review transcript speakers")).toHaveCount(0)
  expect(savedCommitments).toEqual([{ what: "Share revised figures", who: "Blair", due_date: null, event_ids: [201], speaker_ref, expected_who: "Blair" }])
})

test("shows a legacy observation in Russian without an attributed save action", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint === path) return route.fulfill({ json: { report_status: "ready", report: {
      ...report, counterparty_behavior_observations: "Собеседник запросил документы.",
    } } })
  })
  await page.goto("/#/meetings/meeting/report")
  await expect(page.getByRole("heading", { name: "Наблюдения об участниках" })).toBeVisible()
  await expect(page.getByText("Собеседник запросил документы.")).toBeVisible()
  await expect(page.getByRole("checkbox")).toHaveCount(0)
})

test("shows retained lens hints with cited evidence and shares paged history with speaker review", async ({ page }) => {
  const eventReads: string[] = []
  const firstPage = Array.from({ length: 199 }, (_, index) => ({ event_id: index + 1, type: "status" }))
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint === path) return route.fulfill({ json: { report_status: "ready", report } })
    if (endpoint.endsWith("/report/sessions")) return route.fulfill({ json: { sessions: [{ session_id: "call", created_at: "2026-11-25" }] } })
    if (endpoint.startsWith(path + "/sessions/") && endpoint.endsWith("/events")) {
      const after = new URL(route.request().url()).searchParams.get("after")!
      eventReads.push(after)
      return route.fulfill({ json: after === "0" ? [...firstPage,
        { type: "transcript.final", event_id: 200, request_id: "turn", transcript: "Is renewal on Friday?" }] : [
        { type: "response", event_id: 201, request_id: "turn", text: "The agreement sets renewal on Tuesday.",
          hint: { type: "fact_check", evidence: "cited", sources: [{ id: "mcp_1", kind: "mcp", server_name: "Contracts", title: "Signed agreement",
            url: "https://example.com/terms", excerpt: "Renewal takes place on Tuesday." }] } },
        { type: "response", event_id: 202, request_id: "hint_manual", transcript: "internal request", text: "Ask for the amended date." },
        { type: "response", event_id: 203, request_id: "silent", transcript: "Unrelated turn", text: "", hint: null },
      ] })
    }
  })
  await page.goto("/#/meetings/meeting/report")
  const hints = page.getByRole("region", { name: "Lens hints" })
  await expect(hints.getByText("Is renewal on Friday?")).toBeVisible()
  await expect(hints.getByText("The agreement sets renewal on Tuesday.")).toBeVisible()
  await expect(hints.getByRole("link", { name: "Signed agreement" })).toHaveAttribute("href", "https://example.com/terms")
  await expect(hints.getByText("Renewal takes place on Tuesday.")).toBeVisible()
  await expect(hints.getByText("Ask for the amended date.")).toBeVisible()
  await expect(hints.getByText("internal request")).toHaveCount(0)
  await expect(hints.getByText("Unrelated turn")).toHaveCount(0)
  await page.getByText("Review transcript speakers").click()
  await expect(page.locator("details[open]").getByText("Is renewal on Friday?", { exact: true })).toBeVisible()
  expect(eventReads).toEqual(["0", "200"])
})

test("retries a failed confirmed report hint history and reports an empty result in Russian", async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  let historyReads = 0
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint === path) return route.fulfill({ json: { report_status: "ready", report, confirmed_at: "2026-11-25" } })
    if (endpoint.endsWith("/report/sessions")) return ++historyReads === 1 ? route.fulfill({ status: 503, json: {} })
      : route.fulfill({ json: { sessions: [] } })
  })
  await page.goto("/#/meetings/meeting/report")
  const hints = page.getByRole("region", { name: "Подсказки для очков" })
  await expect(hints.getByRole("alert")).toBeVisible()
  await hints.getByRole("button").click()
  await expect(hints.getByText("Сохранённых подсказок нет.")).toBeVisible()
  expect(historyReads).toBe(2)
})


test("counts only eligible guest turns in the same recording and applies the explicit group action", async ({ page }) => {
  const writes: unknown[] = []
  const segment = { speaker: "unknown", guest_tag: 3, transcript: "A recurring voice" }
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint === path) return route.fulfill({ json: { report_status: "ready", report } })
    if (endpoint.endsWith("/report/sessions")) return route.fulfill({ json: { sessions:
      ["first", "second"].map(session_id => ({ session_id, created_at: "2026-11-25" })) } })
    if (endpoint.endsWith("/events")) return route.fulfill({ json: [
      { type: "transcript.final", event_id: 10, segments: [segment, segment, { ...segment, speaker_reviewed: true }] },
      { type: "response", event_id: 11, segments: [segment, segment] },
    ] })
    if (endpoint.endsWith("/speaker-labels")) {
      writes.push(route.request().postDataJSON())
      return route.fulfill({ json: {} })
    }
  })
  await page.goto("/#/meetings/meeting/report")
  await page.getByText("Review transcript speakers").click()
  await page.getByLabel("Assign speaker").first().selectOption("b")
  await page.getByRole("button", { name: "Apply to 2 guest segments" }).first().click()
  expect(writes).toEqual([{ event_id: 10, segment_index: 0, person_id: "b", expected_person_id: null,
    scope: "guest", expected_count: 2 }])
})

test("refreshes a stale agreement owner and preserves an intentional manual override", async ({ page }) => {
  let corrected = false
  const writes: Record<string, unknown>[][] = []
  const speaker_ref = { event_id: 201, segment_index: 0 }
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/people") return route.fulfill({ json: people })
    if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (endpoint !== path) return
    if (route.request().method() === "PATCH") {
      writes.push(route.request().postDataJSON().commitments)
      if (!corrected) {
        corrected = true
        return route.fulfill({ status: 409, json: { message: "Speaker attribution changed. Review the updated agreement before saving." } })
      }
    }
    return route.fulfill({ json: { report_status: "ready", report: { ...report, commitments: [
      { what: "Share figures", who: corrected ? "Blair" : "Alex", due_date: null, event_ids: [201], speaker_ref },
    ] } } })
  })
  await page.goto("/#/meetings/meeting/report")
  await page.getByLabel("What", { exact: true }).fill("Share revised figures")
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByLabel("Who", { exact: true })).toHaveValue("Blair")
  await expect(page.getByLabel("What", { exact: true })).toHaveValue("Share revised figures")
  await page.getByLabel("Who", { exact: true }).fill("Sales")
  await page.getByRole("button", { name: "Save changes" }).click()
  await expect(page.getByText("Changes saved.")).toBeVisible()
  expect(writes[0][0]).toMatchObject({ who: "Alex", expected_who: "Alex", speaker_ref })
  expect(writes[1][0]).toEqual({ what: "Share revised figures", who: "Sales", due_date: null, event_ids: [201] })
})

for (const width of [390, 1440]) {
  test(`long report summary stays fully readable and editable at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const summary = "The participants discussed the meeting agenda. ".repeat(18)
    await mockWorkspace(page, (endpoint, route) => {
      if (endpoint === "/api/meetings") return route.fulfill({ json: [meeting] })
      if (endpoint === path) return route.fulfill({ json: { report_status: "ready", report: { ...report, summary }, confirmed_at: "2026-11-25" } })
    })
    await page.goto("/#/meetings/meeting/report")
    const editor = page.getByRole("textbox", { name: "Summary" })
    await expect(editor).toHaveValue(summary)
    for (const text of [summary, summary + "\nFinal agreement."]) {
      await editor.fill(text)
      expect(await editor.evaluate(el => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth)).toBe(true)
    }
  })
}

test("Russian review distinguishes the assistant assessment from the editable goal status", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 })
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  let submitted: unknown
  await mockWorkspace(page, (endpoint, route) => {
    if (endpoint === "/api/meetings") return route.fulfill({ json: [{ ...meeting, goals: [{ id: "delivery", text: "Согласовать срок" }] }] })
    if (endpoint !== path) return
    if (route.request().method() === "PATCH") submitted = route.request().postDataJSON()
    return route.fulfill({ json: { report_status: "ready", confirmed_at: submitted ? "2026-11-25" : null,
      report: { ...report, goal_statuses: [{ goal_id: "delivery", status: "not_achieved", manual_status: "open" }] } } })
  })
  await page.goto("/#/meetings/meeting/report")
  const confirm = page.getByRole("button", { name: "Проверить и подтвердить" })
  await expect(confirm).toBeInViewport()
  await expect(page.getByText("Оценка ассистента · Не достигнута")).toBeVisible()
  await page.getByLabel("Ваш статус цели").selectOption("in_progress")
  await confirm.click()
  await expect(page.getByText("Отчёт подтверждён.")).toBeVisible()
  expect(submitted).toMatchObject({ confirm: true, goal_statuses: [{ goal_id: "delivery", status: "in_progress" }] })
})

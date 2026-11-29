import { test, expect } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("long contact names stay readable inside the narrow People list and detail", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  const person = { id: "long-name", name: "A".repeat(180) + "@example.org", notes: "" }
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: [person] })
    if (path === "/api/people/long-name") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [] } })
  })
  await page.goto("/#/people")
  const contact = page.getByRole("link", { name: new RegExp(person.name) })
  await expect(contact).toBeVisible()
  const width = () => page.evaluate(() => document.documentElement.scrollWidth)
  expect(await width()).toBeLessThanOrEqual(320)
  await contact.click()
  await expect(page.getByRole("heading", { name: person.name })).toBeVisible()
  expect(await width()).toBeLessThanOrEqual(320)
})

test("switching contacts scopes reports, commitments and preparation links", async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const people = [
    { id: "lin", name: "Lin", notes: "Send a written proposal before the call." },
    { id: "jo", name: "Jo", notes: "" },
  ]
  const meeting = {
    id: "scope", title: "Scope review", person_ids: ["lin"], type: "negotiation",
    scheduled_at: "2026-10-01T12:00:00Z", status: "ended", instructions: "", goals: [],
  }
  const tasks = [
    {id:"draft", what:"Send scope draft", who:"Lin", due_date:"2025-01-01", meeting_id:"scope"},
    {id:"price", what:"Review the price", who:"Ada", due_date:null, meeting_id:"scope"},
    {id:"sample", what:"Request a sample", who:null, due_date:null, meeting_id:"scope"},
  ]
  let completed = false
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: people })
    if (path === "/api/meetings") return route.fulfill({ json: [meeting] })
    if (path === "/api/people/lin") return route.fulfill({ json: {
      ...people[0], recent_reports: [{ meeting_id: "scope", title: meeting.title, summary: "The team agreed on scope." }],
      agreements:["The pilot scope is final."],
      telegram_portrait:{about_status:"ready", about:"Lin leads the pilot.", sections:{agreements:["Older chat-only list."]},facts:[]},
      open_commitments: completed ? tasks.slice(1) : tasks,
    } })
    if (path === "/api/people/lin/commitments") {
      expect(new URL(route.request().url()).searchParams.get("status")).toBe("closed")
      return route.fulfill({json:[...(completed ? [{...tasks[0],status:"done"}] : []),
        {id:"old",what:"Ship a paper copy",who:"Sam",meeting_id:"scope",status:"cancelled",due_date:null}]})
    }
    if (path === "/api/people/lin/materials") return route.fulfill({ json: { offset: 0, next_offset: null, items: [
      { id: "doc", title: "Draft proposal", kind: "file", filename: "scope.pdf", meeting_id: "scope", meeting_title: meeting.title },
      { id: "terms", title: "Agreed terms", kind: "decision", meeting_id: null },
    ] } })
    if (path === "/api/people/jo") return route.fulfill({ json: { ...people[1], recent_reports: [], open_commitments: [] } })
    if (path === "/api/commitments/draft" && route.request().method() === "PATCH") {
      expect(route.request().postDataJSON()).toEqual({ status: "done" })
      completed = true
      return route.fulfill({ json: {} })
    }
  })
  await page.goto("/#/people")
  const directory = page.getByRole("navigation", { name: "People" })
  await expect(directory.getByRole("link", { name: "Lin 1 meeting" })).toHaveAttribute("aria-current", "page")
  const reports = page.getByRole("region", { name: "Confirmed reports" })
  await expect(reports.getByRole("link", { name: meeting.title })).toHaveAttribute("href", "#/meetings/scope/report")
  await expect(reports).toContainText("The team agreed on scope.")
  const commitments = page.getByRole("region", { name: "Commitments" })
  await expect(commitments).toContainText("Overdue since")
  const agreements = page.getByRole("region", {name:"Agreements",exact:true})
  await expect(agreements).toContainText("The pilot scope is final.")
  const portrait = page.getByRole("region",{name:"Portrait",exact:true})
  await expect(portrait).toContainText("Lin leads the pilot.")
  await expect(portrait).not.toContainText("The pilot scope is final.")
  await expect(page.getByText("Older chat-only list.")).toHaveCount(0)
  for (const task of tasks) {
    await expect(portrait).not.toContainText(task.what)
    const row = commitments.getByRole("listitem").filter({hasText:task.what})
    await expect(row).toContainText(task.who ? `Assignee: ${task.who}` : "Assignee not specified")
    await expect(row.getByRole("link",{name:"Source report"})).toHaveAttribute("href","#/meetings/scope/report")
    await expect(agreements).not.toContainText(task.what)
  }
  await commitments.getByRole("listitem").filter({hasText:tasks[0].what}).getByRole("button",{name:"Mark done"}).click()
  await expect(commitments.getByRole("button",{name:"Mark done"})).toHaveCount(2)
  await commitments.getByText("Closed commitments", {exact:true}).click()
  const done = commitments.getByRole("listitem").filter({hasText:tasks[0].what})
  await expect(done).toContainText("Done")
  await expect(done).toContainText("Assignee: Lin")
  const cancelled = commitments.getByRole("listitem").filter({hasText:"Ship a paper copy"})
  await expect(cancelled).toContainText("Cancelled")
  await expect(cancelled).toContainText("Assignee: Sam")
  await expect(agreements).not.toContainText(tasks[0].what)
  const files = page.getByRole("region", { name: "Notes and files" })
  await expect(files).toContainText(people[0].notes)
  await expect(files).toContainText("Draft proposal")
  await expect(files).toContainText("Agreed terms")
  await expect(files.getByRole("link", { name: meeting.title })).toHaveAttribute("href", "#/meetings/scope")
  await directory.getByRole("link", { name: "Jo 0 meetings" }).click()
  await expect(page.getByRole("heading", { name: "Nothing in memory yet" })).toBeVisible()
  await page.getByRole("button", { name: "Add contact notes" }).click()
  await expect(page.getByLabel("Notes", { exact: true })).toBeEditable()
  await expect(page.getByRole("link", { name: "Prepare for next call" })).toHaveAttribute("href", "#/meetings/new?personId=jo")
  await expect(page.getByRole("link", { name: "Ask memory" })).toHaveAttribute("href", "#/memory?personId=jo")
  await expect(reports).toHaveCount(0)
})

test("an imported contact shows the Telegram summary and facts in their portrait without manual notes", async ({ page }) => {
  const person = { id: "ira", name: "Ira", notes: "" }
  const role = { chat_id: "123", message_id: 21, sent_at: "2026-11-25T12:00:00Z" }
  const preference = { ...role, message_id: 22 }
  const portrait = {
    summary: "Роли и проекты\n2026-11-25 — Координирует пилотный проект.",
    facts: [
      { ...role, kind: "role", topic_key: "pilot", text: "Координирует пилотный проект.", evidence: [role] },
      { ...preference, kind: "preference", topic_key: "agenda", text: "Предпочитает заранее получать повестку.", evidence: [preference] },
    ],
  }
  const contacts = [
    { person, portrait },
    { person: { id: "jo", name: "Jo", notes: "" }, portrait: { summary: "", facts: [portrait.facts[1]] } },
    { person: { id: "kai", name: "Kai", notes: "" }, portrait: { summary: "", facts: [] } },
  ]
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: contacts.map(contact => contact.person) })
    const contact = contacts.find(({ person }) => path === `/api/people/${person.id}`)
    if (contact) return route.fulfill({ json: {
      ...contact.person, recent_reports: [], open_commitments: [], telegram_portrait: contact.portrait,
    } })
  })
  await page.goto("/#/people/ira")
  const panel = page.getByRole("region", { name: "Portrait" })
  await expect(panel).toContainText(portrait.summary)
  await expect(panel.getByText(portrait.facts[1].text, { exact: true })).toBeHidden()
  await panel.getByText("Facts from Telegram", { exact: true }).click()
  await expect(panel.getByText(portrait.facts[1].text, { exact: true })).toBeVisible()
  await expect(page.getByRole("heading", { name: "Nothing in memory yet" })).toHaveCount(0)
  const directory = page.getByRole("navigation", { name: "People" })
  await directory.getByRole("link", { name: "Jo 0 meetings" }).click()
  await expect(page.getByRole("heading", { name: "Jo", exact: true })).toBeVisible()
  await expect(panel.getByText(portrait.facts[1].text, { exact: true })).toBeHidden()
  await panel.getByText("Facts from Telegram", { exact: true }).click()
  await expect(panel.getByText(portrait.facts[1].text, { exact: true })).toBeVisible()
  await expect(panel).not.toContainText(portrait.summary)
  await directory.getByRole("link", { name: "Kai 0 meetings" }).click()
  await expect(page.getByRole("heading", { name: "Nothing in memory yet" })).toBeVisible()
  await expect(page.getByText(portrait.facts[1].text)).toHaveCount(0)
})

test("contact materials show linked library documents without meetings and paginate inside this contact", async ({ page }) => {
  const person = { id: "ada", name: "Ada", notes: "" }
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: [person] })
    if (path === "/api/people/ada") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [] } })
    if (path === "/api/people/ada/materials") {
      const offset = Number(new URL(route.request().url()).searchParams.get("offset"))
      const items = offset ? [{ id: "second", title: "Contract", kind: "document" }] :
        [{ id: "first", title: "Agreed budget", kind: "decision" }]
      return route.fulfill({ json: { offset, items, next_offset: offset ? null : 25 } })
    }
    if (path === "/api/knowledge/second") return route.fulfill({ json: { passages: [{ text: "Budget approved.", location: "Page 2" }] } })
  })
  await page.goto("/#/people/ada")
  const files = page.getByRole("region", { name: "Notes and files" })
  await expect(files).toContainText("Agreed budget")
  await expect(page.getByRole("heading", { name: "Nothing in memory yet" })).toHaveCount(0)
  await files.getByRole("button", { name: "Next materials" }).click()
  await files.getByText("Contract", { exact: true }).click()
  await expect(files).toContainText("Budget approved.")
  await files.getByRole("button", { name: "Previous materials" }).click()
  await expect(files).toContainText("Agreed budget")
  await expect(files.getByText("Contract")).toHaveCount(0)
})


test("structured portrait keeps the synthesis distinct and polls only while pending", async ({ page }) => {
  const people = ["lin", "jo", "kai"].map(id => ({ id, name: id, notes: "" }))
  const fields = [
    ["roles_projects", "Roles and projects", "Manages mobile releases."],
    ["priorities", "Priorities", "Protect the mobile release schedule."],
    ["communication", "Communication style", "Prefers a written agenda."],
    ["shared_context", "Shared experience", "Worked together on the kiosk pilot."],
    ["shared_goals", "Shared goals", "Deliver the pilot together."],
    ["agreements", "Agreements", "The team agreed on the pilot scope."],
    ["open_questions", "Open questions", "Who signs off on the release?"],
  ]
  let requests = 0
  let ready = false
  const about = "Lin leads the mobile team and enjoys mentoring engineers."
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: people })
    if (path === "/api/people/lin") {
      requests++
      return route.fulfill({ json: { ...people[0], open_commitments: [], recent_reports: [], telegram_portrait: {
        summary: "Legacy summary with all sections", facts: [{kind:"role", topic_key:"pilot", text:"Supporting observation."}],
        about_status: ready ? "ready" : "pending", about: ready ? about : "Stale description",
        sections: Object.fromEntries(fields.map(([key,,line]) => [key,[line]])),
      } } })
    }
    if (path === "/api/people/jo") return route.fulfill({ json: { ...people[1], open_commitments: [], recent_reports: [],
      telegram_portrait: {sections:{communication:["Likes advance notice."]}, facts:[], about_status:"insufficient", about:"", summary:""} } })
    if (path === "/api/people/kai") return route.fulfill({ json: { ...people[2], open_commitments: [], recent_reports: [],
      telegram_portrait: {sections:{}, facts:[], about_status:"insufficient", about:"", summary:""} } })
  })
  await page.goto("/#/people/lin")
  const panel = page.getByRole("region", { name: "Portrait", exact:true })
  const synthesis = panel.getByRole("region", { name: "About the person" })
  await expect(synthesis.getByRole("status")).toBeVisible()
  await expect(panel.getByText("Stale description")).toHaveCount(0)
  await expect(panel.getByText("Legacy summary with all sections")).toHaveCount(0)
  for (const [,label,line] of fields) {
    await expect(page.getByRole("region", { name:label, exact:true }).getByText(line, {exact:true})).toBeVisible()
    await expect(panel.getByRole("region", { name:label, exact:true })).toHaveCount(0)
  }
  await expect(panel.getByText("Supporting observation.")).toBeHidden()
  ready = true
  await expect(synthesis).toContainText(about)
  const completed = requests
  await page.waitForTimeout(1800)
  expect(requests).toBe(completed)
  await page.getByRole("navigation", {name:"People"}).getByRole("link", {name:"jo 0 meetings"}).click()
  await expect(synthesis).toContainText("There are too few confirmed facts to describe this person yet.")
  await expect(panel.getByText(about)).toHaveCount(0)
  await page.getByRole("navigation", {name:"People"}).getByRole("link", {name:"kai 0 meetings"}).click()
  await expect(page.getByRole("heading", {name:"Nothing in memory yet"})).toBeVisible()
  await page.getByRole("button", {name:"Add contact notes"}).click()
  await expect(page.getByLabel("Notes", {exact:true})).toBeEditable()
})

test("a pending portrait disappears when the next contact read revokes access", async ({ page }) => {
  const person = {id:"ada", name:"Ada", notes:""}
  let revoked = false
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({json:[person]})
    if (path === "/api/people/ada") return revoked ? route.fulfill({status:403,json:{}}) : route.fulfill({json:{
      ...person, recent_reports:[], open_commitments:[], telegram_portrait:{about_status:"pending", sections:{priorities:["Private objective"]}, facts:[]},
    }})
  })
  await page.goto("/#/people/ada")
  await expect(page.getByText("Private objective")).toBeVisible()
  revoked = true
  await expect(page.getByRole("button",{name:"Retry loading contact"})).toBeVisible()
  await expect(page.getByText("Private objective")).toHaveCount(0)
  await expect(page.getByRole("button", {name:"Add contact notes"})).toBeVisible()
})

test("a monthly portrait distinguishes a hypothesis and reveals its original examples", async ({ page }) => {
  const person = { id: "ira", name: "Ira", notes: "" }
  const evidence = [
    { chat_id: "123", message_id: 5, sent_at: "2026-11-03T12:00:00Z", quote: "Какой срок?" },
    { chat_id: "123", message_id: 19, sent_at: "2026-11-23T13:00:00Z", quote: "Когда сдаём?" },
  ]
  const behavior = "Спрашивает о сроках до начала задачи."
  const hypothesis = "Возможно, стремится заранее оценить нагрузку."
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/people") return route.fulfill({ json: [person] })
    if (path === "/api/people/ira") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [],
      telegram_portrait: { about_status: "ready", about: behavior + " " + hypothesis, facts: [
        { kind: "behavior", topic_key: "сроки", text: behavior, evidence },
        { kind: "hypothesis", topic_key: "сроки", text: hypothesis, evidence },
      ] } } })
  })
  await page.goto("/#/people/ira")
  const panel = page.getByRole("region", { name: "Portrait", exact: true })
  await expect(panel.getByRole("region", { name: "Observed behavior" })).toContainText(behavior)
  const guesses = panel.getByRole("region", { name: "Hypotheses" })
  await expect(guesses).toContainText(hypothesis)
  await expect(guesses.getByText(evidence[0].quote)).toBeHidden()
  await guesses.getByText("Examples from the conversation").click()
  await expect(guesses.getByText(evidence[0].quote)).toBeVisible()
  await expect(guesses.locator("time").first()).toHaveAttribute("datetime", evidence[0].sent_at)
  await expect(panel.getByText(behavior, { exact: true })).toHaveCount(1)
})

test("a visible contact refreshes Telegram agreements and promises with attributed evidence", async ({page}) => {
  const person = {id:"kim", name:"Kim", notes:""}
  let arrived = false
  const evidence = [{message_id:11,actor:"owner",sent_at:"2026-11-26T12:00:00Z",quote:"Start on Monday?"},
    {message_id:12,actor:"contact",sent_at:"2026-11-26T12:03:00Z",quote:"Yes, Monday. I will send the scope."}]
  await mockWorkspace(page,(path,route) => {
    if (path === "/api/people") return route.fulfill({json:[person]})
    if (path === "/api/people/kim/materials") return route.fulfill({json:{offset:0,next_offset:null,
      items:arrived ? [{id:"scope", title:"Scope.pdf", kind:"document"}] : []}})
    if (path === "/api/people/kim") return route.fulfill({json:{...person, recent_reports:[],
      agreements:arrived ? ["Start on Monday"] : [], telegram_agreements:arrived ? [{id:"idea",text:"Start on Monday",chat_id:"77",evidence}] : [],
      open_commitments:arrived ? [{id:"promise",what:"Send the scope",who:"Kim",meeting_id:null,status:"open",due_date:null,
        source:"telegram",chat_id:"77",evidence:evidence.slice(1)}] : []}})
  })
  await page.clock.install()
  await page.goto("/#/people/kim")
  await expect(page.getByRole("heading",{name:"Nothing in memory yet"})).toBeVisible()
  arrived = true
  await page.clock.fastForward(35_000)
  await expect(page.getByRole("region",{name:"Notes and files"})).toContainText("Scope.pdf")
  const agreements=page.getByRole("region",{name:"Agreements",exact:true})
  await expect(agreements.getByText("Start on Monday",{exact:true})).toBeVisible()
  await agreements.getByText("Telegram messages").click()
  await expect(agreements.getByText("Start on Monday?",{exact:true})).toBeVisible()
  await expect(agreements.getByText("You",{exact:true})).toBeVisible()
  const tasks=page.getByRole("region",{name:"Commitments",exact:true})
  await tasks.getByText("Telegram messages").click()
  await expect(tasks.getByText(evidence[1].quote,{exact:true})).toBeVisible()
  await expect(tasks.getByRole("link",{name:"Source report"})).toHaveCount(0)
})

for (const width of [360, 590, 1440]) {
  test(`meeting document has an independent reader at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const person = { id: "ada", name: "Ada", notes: "" }
    const title = "Meeting notes.pdf"
    await mockWorkspace(page, (path, route) => {
      if (path === "/api/people") return route.fulfill({ json: [person] })
      if (path === "/api/people/ada") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [] } })
      if (path === "/api/people/ada/materials") return route.fulfill({ json: { offset: 0, next_offset: null,
        items: [{ id: "doc", title, kind: "file", filename: title, meeting_id: "meet", meeting_title: "Review" }] } })
      if (path === "/api/meetings/meet/materials/doc") return route.fulfill({ json: { content: ("Длинный документ\n" + "a".repeat(180) + "\n").repeat(60) + "End" } })
    })
    await page.goto("/#/people/ada")
    const summary = page.getByText(title, { exact: true })
    await summary.click()
    const reader = page.getByRole("region", { name: title, exact: true })
    await reader.focus()
    const start = await page.evaluate(() => window.scrollY)
    const box = await reader.boundingBox()
    expect(box!.width).toBeGreaterThan(width === 590 ? 450 : 280)
    expect(box!.height).toBeLessThanOrEqual(416)
    expect(await reader.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true)
    await reader.press("End")
    await expect.poll(() => reader.evaluate(el => el.scrollTop + el.clientHeight >= el.scrollHeight - 1)).toBe(true)
    expect(await page.evaluate(() => window.scrollY)).toBe(start)
    await summary.click()
    await expect(reader).toHaveCount(0)
  })
}

for (const width of [390, 1440]) {
  test(`knowledge document uses the contact column at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 })
    const person = { id: "ada", name: "Ada", notes: "" }
    await mockWorkspace(page, (path, route) => {
      if (path === "/api/people") return route.fulfill({ json: [person] })
      if (path === "/api/people/ada") return route.fulfill({ json: { ...person, recent_reports: [], open_commitments: [] } })
      if (path.endsWith("/ada/materials")) return route.fulfill({ json: { offset: 0, items: [{ id: "doc", title: "Cedar.txt", kind: "document" }], next_offset: null } })
      if (path === "/api/knowledge/doc") return route.fulfill({ json: { passages: [{ text: "A long excerpt. ".repeat(600), location: "p. 1" }] } })
    })
    await page.goto("/#/people/ada")
    await page.getByText("Cedar.txt", { exact: true }).click()
    const reader = page.getByRole("region", { name: "What the lens can quote" })
    await expect(page.getByRole("heading", { name: "What the lens can quote" })).toHaveCSS("font-size", "13px")
    await expect(reader.locator("blockquote")).toHaveCSS("margin-inline-start", "0px")
    expect(await reader.evaluate(el => el.scrollHeight > el.clientHeight && el.scrollWidth === el.clientWidth)).toBe(true)
  })
}

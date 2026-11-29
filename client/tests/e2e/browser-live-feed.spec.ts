import { expect, test, type WebSocketRoute } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test("browser replays the transcript and resumes after the last event without recording", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", { value: () => {
      document.documentElement.dataset.microphoneRequested = "true"
      return Promise.reject(new Error("Unexpected microphone request"))
    } })
  })
  let joins = 0
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/meetings") return route.fulfill({ json: [{
      id: "test", title: "Design review", type: "negotiation", person_ids: [], goals: [], status: "draft",
    }] })
    if (path.endsWith("/live-sessions")) {
      joins++
      return route.fulfill({ json: { session_id: "session" } })
    }
  })
  const messages: unknown[] = []
  let connection: WebSocketRoute
  await page.routeWebSocket("**/api/meetings/test/live", socket => {
    connection = socket
    socket.onMessage(data => {
      const message = JSON.parse(String(data))
      messages.push(message)
      if (message.type !== "session.start") return
      const event = message.after_event_id === 0
        ? { event_id: 4, transcript: "First turn", text: "A cited hint" }
        : { event_id: 7, transcript: "Missed turn", text: "New hint" }
      socket.send(JSON.stringify({ type: "response", ...event }))
      socket.send(JSON.stringify({ type: "session.resumed", session_id: "session" }))
    })
  })
  await page.goto("/#/meetings/test/live")
  await expect(page.getByText("Watching live")).toBeVisible()
  await expect(page.getByText("First turn", { exact: false })).toBeVisible()
  await expect(page.getByText("A cited hint")).toBeVisible()
  expect(joins).toBe(1)
  await connection!.close()
  await page.getByRole("button", { name: "Reconnect" }).click()
  await expect(page.getByText("Missed turn", { exact: false })).toBeVisible()
  await expect(page.getByText("First turn", { exact: false })).toHaveCount(1)
  await expect(page.getByRole("button", { name: /Start recording|Calibrate|End meeting|Request hint|Save moment|Dismiss hint/ })).toHaveCount(0)
  await expect(page.locator("[data-microphone-requested]")).toHaveCount(0)
  expect(messages).toEqual([0, 4].map(after_event_id => ({
    type: "session.start", session_id: "session", access_token: "test-token", after_event_id,
  })))
})

for (const language of ["en", "ru"] as const) {
  test(`shows a guest inline and renders hint evidence (${language})`, async ({ page }) => {
    await page.addInitScript(lang => localStorage.setItem("workspace.interface-language", lang), language)
    const ru = language === "ru"
    const session = "/api/meetings/test/live-sessions/session"
    const guest = { speaker: "other", guest_tag: 3, transcript: "Choose today" }
    const owner = { speaker: "user", transcript: "Why today?" }
    const turn = { event_id: 4, type: "transcript.final", request_id: "r", segments: [owner, guest] }
    const response = { event_id: 5, type: "response", request_id: "r", text: "Ask what changes tomorrow.",
      hint: { type: "tactic", sources: [] } }
    const labeled = { event_id: 8, type: "speaker.labeled", target_event_id: 4, segment_index: 1,
      guest_tag: 3, person_id: "b", person_name: "Bea" }
    await mockWorkspace(page, (path, route) => {
      if (path === "/api/people") return route.fulfill({ json: [{ id: "a", name: "Ana" }, { id: "b", name: "Bea" }] })
      if (path === "/api/meetings") return route.fulfill({ json: [{
        id: "test", title: "Call", type: "negotiation", person_ids: ["a", "b"], goals: [], status: "draft",
      }] })
      if (path.endsWith("/live-sessions")) return route.fulfill({ json: { session_id: "session" } })
      if (path === session + "/events") return route.fulfill({ json: [turn, response, labeled] })
    })
    await page.routeWebSocket("**/api/meetings/test/live", socket => socket.onMessage(() => {
      for (const event of [turn, response, { event_id: 6, type: "response", request_id: "hint_1",
        text: "Check the terms.", hint: { type: "question", sources: [{ kind: "mcp", id: "mcp_1", server_name: "Research",
          title: "Terms", excerpt: "Renewal date", url: "https://example.com/terms" }] } },
      { type: "request.error", event_id: 9, message: "Failed to recognize speech. Resend the audio packet with a new request_id." },
      { type: "session.resumed" }]) socket.send(JSON.stringify(event))
    }))
    await page.goto("/#/meetings/test/live")
    const select = page.getByRole("combobox", { name: ru ? "Указать говорящего" : "Assign speaker" })
    await expect(page.getByRole("alert")).toContainText(ru ? "Повторите её во время записи." : "Repeat it when recording.")
    await expect(select).toHaveCount(0)
    await expect(page.getByText(ru ? "Собеседник ·" : "Interlocutor ·")).toBeVisible()
    await expect(page.getByText(ru ? "Тактика ·" : "Tactic ·")).toBeVisible()
    await page.getByText(ru ? "Источники подсказки (1)" : "Hint sources (1)").click()
    await expect(page.getByRole("link", { name: "Terms" })).toHaveAttribute("href", "https://example.com/terms")
    await expect(page.getByText("Renewal date")).toBeVisible()
    await expect(page.getByText(/Fragment NaN/)).toHaveCount(0)
  })
}

for (const personIds of [[], ["a"]]) test(`a numbered voice is shown as Собеседник with ${personIds.length} listed contacts`, async ({ page }) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  await mockWorkspace(page, (path, route) => {
    if (path === "/api/meetings") return route.fulfill({ json: [{
      id: "test", title: "Call", type: "negotiation", person_ids: personIds, goals: [], status: "draft",
    }] })
    if (path.endsWith("/live-sessions")) return route.fulfill({ json: { session_id: "session" } })
  })
  await page.routeWebSocket("**/api/meetings/test/live", socket => socket.onMessage(() => {
    socket.send(JSON.stringify({ type: "transcript.final", event_id: 1, request_id: "r", segments: [
      { speaker: "user", transcript: "Привет" }, { speaker: "other", guest_tag: 5, transcript: "Слушаю" },
      { speaker: "unknown", packet_speaker: 0, transcript: "Да ничего" },
    ] }))
    socket.send(JSON.stringify({ type: "session.resumed" }))
  }))
  await page.goto("/#/meetings/test/live")
  await expect(page.getByText("Вы ·", {exact:true})).toBeVisible()
  await expect(page.getByText("Собеседник ·", {exact:true})).toBeVisible()
  await expect(page.getByText("Гость 5 ·")).toHaveCount(0)
  await expect(page.getByText("Говорящий неизвестен · Да ничего")).toBeVisible()
})

test("only a confirmed additional voice numbers earlier turns in a spontaneous call", async ({page}) => {
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  await mockWorkspace(page,(path,route)=>{
    if (path === "/api/meetings") return route.fulfill({json:[{
      id:"test",title:"Call",type:"negotiation",person_ids:[],goals:[],status:"draft",
    }]})
    if (path.endsWith("/live-sessions")) return route.fulfill({json:{session_id:"session"}})
  })
  let connection: WebSocketRoute
  const packet=(id:number,tag:number,transcript:string,confirmed=false)=>JSON.stringify({
    event_id:id,request_id:String(id),type:"transcript.final",
    segments:[{speaker:"other",guest_tag:tag,guest_confirmed:confirmed,transcript}],
  })
  await page.routeWebSocket("**/api/meetings/test/live",socket=>{
    connection=socket
    socket.onMessage(()=>{
      socket.send(packet(1,5,"Первая реплика",true))
      socket.send(packet(2,8,"Новый голос"))
      socket.send(JSON.stringify({type:"session.resumed"}))
    })
  })
  await page.goto("/#/meetings/test/live")
  await expect(page.getByText("Собеседник ·",{exact:true})).toHaveCount(2)
  connection!.send(packet(3,8,"Следующая реплика",true))
  await expect(page.getByText("Собеседник 1 · Первая реплика")).toBeVisible()
  await expect(page.getByText("Собеседник 2 · Новый голос")).toBeVisible()
  await expect(page.getByText("Собеседник 2 · Следующая реплика")).toBeVisible()
})

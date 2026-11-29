import { expect, test, type Page } from "@playwright/test"

async function mockMeeting(page: Page, options: { voiced?: boolean; rejectFirstStop?: boolean; deviceStatus?: boolean; delayStartup?: boolean; nativeLists?: boolean; signedOut?: boolean } = {}) {
  await page.route("https://fonts.googleapis.com/**", route => route.fulfill({ contentType: "text/css", body: "" }))
  if (!options.signedOut) await page.addInitScript(() => sessionStorage.setItem("workspace.account.session", "mock-session"))
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    if (path === "/api/me") return route.fulfill({ json: {
      id: "user", name: "Owner", preferences: { language: "en", hint_types: [], hint_frequency: "normal" },
    } })
    if (path === "/api/meetings") return route.fulfill({ json: [{
      id: "test", title: "Design review", type: "negotiation", person_ids: [], goals: [], status: "draft",
    }] })
    if (path === "/api/people") return route.fulfill({ json: [] })
    if (path.endsWith("/live-sessions")) return route.fulfill({ json: { session_id: "session" } })
    return route.fulfill({ status: 404 })
  })
  await page.route("**/@evenrealities_even_hub_sdk.js*", route => route.fulfill({
    contentType: "application/javascript",
    body: `
      export class CreateStartUpPageContainer { constructor(options) { Object.assign(this, options) } }
      export const TextContainerProperty = CreateStartUpPageContainer
      export const ListContainerProperty = CreateStartUpPageContainer
      export const ListItemContainerProperty = CreateStartUpPageContainer
      export const TextContainerUpgrade = CreateStartUpPageContainer
      export const OsEventTypeList = { CLICK_EVENT: 0, DOUBLE_CLICK_EVENT: 9, SCROLL_TOP_EVENT: 1, SCROLL_BOTTOM_EVENT: 2, FOREGROUND_EXIT_EVENT: 3, FOREGROUND_ENTER_EVENT: 4 }
      export const StartUpPageCreateResult = { success: 0 }
      let receive, stops = 0, boxes = []
      function render() {
        const text = [...boxes].sort((a,b) => a.yPosition-b.yPosition || a.xPosition-b.xPosition).map(box => (box.borderWidth && box.containerName.startsWith("option") ? "> " : "") + box.content).join("\\n")
        state.lens = text
        state.boxes = JSON.stringify(boxes)
        if (state.traceLens === "yes") window.dispatchEvent(new CustomEvent("lens-frame", { detail: text }))
        return ${Boolean(options.deviceStatus)} || !text.includes("Listening")
      }
      const state = document.documentElement.dataset
      function count(key) { state[key] = String(Number(state[key] || 0) + 1) }
      export async function waitForEvenAppBridge() {
        return {
          createStartUpPageContainer: async page => {
            boxes = page.textObject
            count("startups")
            if (${Boolean(options.delayStartup)}) await new Promise(resolve => window.addEventListener("finish-startup", resolve, { once: true }))
            return 0
          },
          rebuildPageContainer: async page => {
            if (page.listObject?.length && !${Boolean(options.nativeLists)}) return false
            if (page.textObject[0].containerName === "main") count("rebuilds")
            boxes = page.textObject
            state.nativeRows = JSON.stringify(page.listObject?.[0]?.itemContainer.itemName ?? [])
            return render()
          },
          onDeviceStatusChanged: ${Boolean(options.deviceStatus)} ? callback => {
            count("watchers")
            const handler = ({ detail }) => callback({
              isDisconnected: () => detail === "disconnected",
              isConnectionFailed: () => detail === "connectionFailed",
              isConnected: () => detail === "connected",
            })
            window.addEventListener("device-status", handler)
            return () => window.removeEventListener("device-status", handler)
          } : undefined,
          onEvenHubEvent(listener) {
            count("subscriptions")
            const list = ({ detail }) => listener({ listEvent: detail })
            window.addEventListener("glasses-list", list)
            receive = listener
            const gesture = ({ detail }) => listener({ textEvent: { eventType: detail } })
            const pcm = ({ detail }) => listener({ audioEvent: { audioPcm: detail } })
            window.addEventListener("glasses-pcm", pcm)
            window.addEventListener("glasses-gesture", gesture)
            return () => {
              count("unsubscribes")
              window.removeEventListener("glasses-pcm", pcm)
              window.removeEventListener("glasses-gesture", gesture)
              window.removeEventListener("glasses-list", list)
              receive = undefined
            }
          },
          textContainerUpgrade: async update => {
            if (update.containerName === "heading") count("headingUpgrades")
            const box = boxes.find(box => box.containerID === update.containerID)
            if (!box) return false
            box.content = update.content
            return render()
          },
          async audioControl(enabled) {
            if (enabled) {
              state.mic = "on"
              const samples = Int16Array.from({length:640}, (_,i) => ${options.voiced ? "i % 2 ? 2000 : -2000" : "0"})
              receive({ audioEvent: { audioPcm: new Uint8Array(samples.buffer) } })
              return true
            }
            state.stops = String(++stops)
            if (${Boolean(options.rejectFirstStop)} && stops === 1) return false
            state.mic = "off"
            return true
          }
        }
      }
    `,
  }))
}

async function deliverUtterance(page: Page) {
  await page.evaluate(() => {
    const samples = Int16Array.from({length:960}, (_,i) => Math.round(1800 * Math.sin(i * 0.1)))
    for (const detail of [new Uint8Array(samples.buffer), new Uint8Array(640 * 40)]) {
      window.dispatchEvent(new CustomEvent("glasses-pcm", {detail}))
    }
  })
}

async function mockAudioSocket(page: Page, responseHint?: string | string[]) {
  const delivered = { bytes: 0, commits: 0, sessions: 0 }
  let publishHint: (() => void) | undefined
  await page.routeWebSocket("**/api/meetings/test/live", socket => {
    socket.onMessage(data => {
      if (typeof data !== "string") {
        delivered.bytes += data.length - 19
        const hex = data.subarray(1, 17).toString("hex")
        const id = [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-")
        socket.send(JSON.stringify({ type: "audio.accepted", seq: data.readUInt16BE(17), request_id: id }))
        return
      }
      const message = JSON.parse(data)
      if (message.type === "session.start") {
        delivered.sessions++
        socket.send(JSON.stringify({ type: "session.resumed", session_id: "session" }))
        if (responseHint) publishHint ??= () => socket.send(JSON.stringify({
          type: "response", event_id: delivered.commits, request_id: "utterance-" + delivered.commits, transcript: "Spoken turn " + delivered.commits, text: Array.isArray(responseHint) ? responseHint[delivered.commits - 1] : responseHint, hint: { type: "question" },
        }))
      }
      if (message.type === "input_audio_buffer.commit") {
        delivered.commits++
        publishHint?.()
        socket.send(JSON.stringify({ type: "request.accepted", request_id: message.request_id }))
      }
    })
  })
  return delivered
}

test("stalled live handshake times out once and a manual reconnect restores recording", async ({ page }) => {
  await mockMeeting(page)
  await page.clock.install()
  let starts = 0
  await page.routeWebSocket("**/api/meetings/test/live", socket => {
    socket.onMessage(data => {
      if (typeof data !== "string" || JSON.parse(data).type !== "session.start") return
      if (++starts > 1) socket.send(JSON.stringify({ type: "session.resumed", session_id: "session" }))
    })
  })
  await page.goto("/#/meetings/test/live")
  await expect.poll(() => starts).toBe(1)
  const record = page.getByRole("button", { name: "Start recording" })
  await expect(record).toBeDisabled()
  await page.clock.fastForward(16_000)
  await expect(page.getByRole("alert")).toContainText("Live connection timed out")
  await page.clock.fastForward(30_000)
  expect(starts).toBe(1)
  await page.getByRole("button", { name: "Reconnect" }).click()
  await expect(record).toBeEnabled()
  await page.clock.fastForward(30_000)
  await expect(page.getByRole("alert")).toHaveCount(0)
  expect(starts).toBe(2)
})

test("foreground recording warns before capture and stops when the glasses app goes into the background", async ({ page }) => {
  await mockMeeting(page, { deviceStatus: true })
  await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await expect(page.getByText("Keep Bullshift open on your glasses while recording. You can minimize Even on your phone.")).toBeVisible()
  await page.getByRole("button", { name: "Start recording" }).click()
  await expect(page.locator("html")).toHaveAttribute("data-mic", "on")
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: 3 })))
  await expect(page.locator("html")).toHaveAttribute("data-mic", "off")
})

test("continuous capture delivers speech with the phone hidden and stops on glasses exit", async ({ page }) => {
  await mockMeeting(page, { deviceStatus: true })
  const delivered = await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await expect(page.getByRole("switch", { name: "Continuous listening" })).toHaveCount(0)
  await page.getByRole("button", { name: "Start recording" }).click()
  await expect(page.locator("html")).toHaveAttribute("data-mic", "on")
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await deliverUtterance(page)
  await expect.poll(() => delivered.commits).toBe(1)
  expect(delivered.bytes).toBeGreaterThanOrEqual(640 * 2)
  await expect(page.locator("html")).toHaveAttribute("data-mic", "on")
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: 3 })))
  await expect(page.locator("html")).toHaveAttribute("data-mic", "off")
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: false })
    document.dispatchEvent(new Event("visibilitychange"))
  })
  await expect(page.getByRole("button", { name: "Start recording" })).toBeEnabled()
  expect(delivered.commits).toBe(1)
})

test("a failed recording indicator stops capture and preserves a failed microphone stop for explicit retry", async ({ page }) => {
  await mockMeeting(page, { voiced: true, rejectFirstStop: true })
  const delivered = await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button", { name: "Start recording" }).click()
  await expect(page.getByRole("alert")).toHaveText("Glasses display unavailable")
  await expect(page.getByRole("status")).toContainText("Microphone stop unconfirmed")
  await expect(page.locator("html")).toHaveAttribute("data-stops", "1")
  expect(delivered.commits).toBe(0)
  await page.getByRole("button", { name: "Stop listening" }).click()
  await expect(page.getByRole("status")).toHaveText("Audio queued")
  await expect(page.locator("html")).toHaveAttribute("data-mic", "off")
  await expect(page.locator("html")).toHaveAttribute("data-stops", "2")
  expect(delivered.bytes).toBe(1280)
  expect(delivered.commits).toBe(1)
})

test("continuous listening stops once when the glasses cannot display the recording indicator", async ({ page }) => {
  await mockMeeting(page)
  await page.clock.install()
  await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await expect(page.getByRole("switch", { name: "Continuous listening" })).toHaveCount(0)
  await page.getByRole("button", { name: "Start recording" }).click()
  await expect(page.getByRole("alert")).toHaveText("Glasses display unavailable")
  await expect(page.locator("html")).toHaveAttribute("data-mic", "off")
  await expect(page.getByRole("button", { name: "Start recording" })).toBeEnabled()
  await page.clock.fastForward(60_000)
  await expect(page.locator("html")).toHaveAttribute("data-stops", "1")
})

test("a physical disconnect delivers pending audio and reconnects the glasses once", async ({ page }) => {
  await mockMeeting(page, { voiced: true, deviceStatus: true })
  const delivered = await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  const html = page.locator("html")
  const start = page.getByRole("button", { name: "Start recording" })
  await start.click()
  await expect(html).toHaveAttribute("data-mic", "on")
  await page.evaluate(() => {
    for (const detail of ["disconnected", "connectionFailed"]) {
      window.dispatchEvent(new CustomEvent("device-status", { detail }))
    }
  })
  await expect(page.getByText(/Connect your glasses and open this meeting/)).toBeVisible()
  await expect.poll(() => delivered.commits).toBe(1)
  expect(delivered.bytes).toBe(1280)
  await page.evaluate(() => {
    for (const detail of ["connected", "connected"]) window.dispatchEvent(new CustomEvent("device-status", { detail }))
  })
  await expect(start).toBeEnabled()
  await expect(html).toHaveAttribute("data-mic", "off")
  await expect(html).toHaveAttribute("data-watchers", "1")
  await expect(html).toHaveAttribute("data-startups", "1")
  await expect(html).toHaveAttribute("data-rebuilds", "1")
  await expect(html).toHaveAttribute("data-subscriptions", "2")
  await expect(html).toHaveAttribute("data-unsubscribes", "1")
  await start.click()
  await page.getByRole("button", { name: "Stop listening" }).click()
  await expect.poll(() => delivered.commits).toBe(2)
  expect(delivered.bytes).toBe(2560)
})

test("a disconnect during startup cannot publish duplicate native subscriptions", async ({ page }) => {
  await mockMeeting(page, { deviceStatus: true, delayStartup: true })
  const delivered = await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  const html = page.locator("html")
  await expect(html).toHaveAttribute("data-startups", "1")
  await expect(page.getByText("Watching live")).toBeVisible()
  await page.evaluate(() => {
    for (const detail of ["disconnected", "connected", "connected"]) {
      window.dispatchEvent(new CustomEvent("device-status", { detail }))
    }
    window.dispatchEvent(new Event("finish-startup"))
  })
  await expect(page.getByRole("button", { name: "Start recording" })).toBeEnabled()
  await expect(html).toHaveAttribute("data-rebuilds", "1")
  await expect(html).toHaveAttribute("data-subscriptions", "1")
  expect(delivered.sessions).toBe(1)
})

test("the recording clock catches up after delayed timer callbacks", async ({ page }) => {
  await mockMeeting(page, { deviceStatus: true })
  await mockAudioSocket(page)
  await page.clock.install()
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button", { name: "Start recording" }).click()
  await expect(page.locator("html")).toHaveAttribute("data-mic", "on")
  // The SDK enables the microphone before the recording clock is mounted.
  const indicator = page.getByRole("status")
  await expect(indicator).toContainText("00:01")
  await page.clock.fastForward(65_000)
  await expect(indicator).toContainText("01:06")
})

test("simulator refocus keeps the recording and repaints a cleared lens", async ({ page }) => {
  await mockMeeting(page, { deviceStatus: true })
  const delivery = await mockAudioSocket(page)
  await page.clock.install()
  await page.goto("/?simulator=1#/meetings/test/live")
  await page.getByRole("button", { name: "Start recording" }).click()
  await expect(page.locator("html")).toHaveAttribute("data-lens", /REC.*00:01/)
  await page.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, value: true })
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: 3 }))
  })
  await page.clock.fastForward(60000)
  await page.evaluate(() => {
    document.documentElement.dataset.lens = ""
    Object.defineProperty(document, "hidden", { configurable: true, value: false })
    document.dispatchEvent(new Event("visibilitychange"))
    window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: 4 }))
  })
  await expect(page.locator("html")).toHaveAttribute("data-lens", /REC.*01:0/)
  await expect(page.locator("html")).toHaveAttribute("data-mic", "on")
  expect(delivery.commits).toBe(0)
})

test("live hints show cited material and memory sources and flag unconfirmed claims", async ({ page }) => {
  await mockMeeting(page)
  await page.routeWebSocket("**/api/meetings/test/live", socket => {
    socket.onMessage(data => {
      if (JSON.parse(String(data)).type !== "session.start") return
      socket.send(JSON.stringify({ type: "session.resumed", session_id: "session" }))
      socket.send(JSON.stringify({ type: "response", event_id: 1, text: "Review the deadline.", hint: {
        type: "fact_check", evidence: "cited", sources: [
          { id: "material_1", material_id: "brief", title: "Signed schedule", ordinal: 0,
            url: "https://example.org/schedule", excerpt: "Delivery by March 1." },
          { id: "memory_1", kind: "person_memory", memory_kind: "commitment", meeting_id: "prior", source_id: "commitment_a" },
        ],
      } }))
      socket.send(JSON.stringify({ type: "response", event_id: 2, text: "Ask for a source.", hint: {
        type: "fact_check", evidence: "unconfirmed", sources: [],
      } }))
    })
  })
  await page.goto("/#/meetings/test/live")
  await page.getByText("Hint sources (2)").click()
  await expect(page.getByRole("link", { name: "Signed schedule" })).toHaveAttribute("href", "https://example.org/schedule")
  await expect(page.getByText("Delivery by March 1.")).toBeVisible()
  await expect(page.getByRole("link", { name: "Commitment from a prior meeting" })).toHaveAttribute("href", "#/meetings/prior/report")
  await expect(page.getByText("Unconfirmed fact check")).toBeVisible()
})

test("G2 gestures control continuous listening, live actions and confirmed ending", async ({ page }) => {
  await mockMeeting(page, { deviceStatus: true })
  const actions: unknown[] = []
  let publish: (event: object) => void = () => { throw new Error("Live session unavailable") }
  await page.routeWebSocket("**/api/meetings/test/live", socket => {
    publish = event => socket.send(JSON.stringify(event))
    socket.onMessage(data => {
      const message = JSON.parse(String(data))
      if (message.type === "session.start") publish({ type: "session.resumed" })
      if (message.type === "meeting.action") actions.push(message)
    })
  })
  let endings = 0
  await page.route("**/api/meetings/test/end", route => {
    endings++
    return route.fulfill({ json: {} })
  })
  const gesture = (code: number) => page.evaluate(eventType => {
    window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: eventType }))
  }, code)
  const press = () => gesture(0)
  const down = () => gesture(2)
  const up = () => gesture(1)
  const html = page.locator("html")
  const lens = (pattern: RegExp) => expect(html).toHaveAttribute("data-lens", pattern)

  await page.goto("/#/meetings/test/live")
  await expect(page.getByRole("button", { name: "Start recording" })).toBeEnabled()
  await press()
  await expect(page.getByRole("button", { name: "Stop listening" })).toBeEnabled()
  await down()
  await lens(/Listening · REC[\s\S]*> Request hint/)
  await press()
  await expect.poll(() => actions).toEqual([{ type: "meeting.action", action: "next_hint" }])

  publish({ event_id: 1, type: "response", transcript: "First turn", request_id: "first" })
  await up()
  await lens(/Save moment/)
  await down()
  await lens(/> Save moment/)
  publish({ event_id: 2, type: "response", text: "Clarify cost", request_id: "hint_only", transcript: "prompt" })
  await lens(/Dismiss hint[\s\S]*> Save moment/)
  for (const [gesture, label] of [[down, "> End meeting"], [down, "> Return to listening"], [up, "> End meeting"]] as const) {
    await gesture()
    await lens(new RegExp(label))
    const boxes = JSON.parse((await html.getAttribute("data-boxes"))!)
    expect(boxes[0]).toMatchObject({containerName:"option1",isEventCapture:1})
    expect(boxes).toContainEqual(expect.objectContaining({containerName:"heading",yPosition:20,isEventCapture:0}))
  }
  await up()
  await lens(/> Save moment/)
  publish({ event_id: 3, type: "transcript.final", transcript: "Pending", request_id: "pending" })
  await press()
  await expect.poll(() => actions.at(-1)).toEqual({ type: "meeting.action", action: "mark_moment", target_event_id: 1 })
  await down()
  await lens(/> Request hint/)
  await down()
  await lens(/> Dismiss hint/)
  await press()
  await expect.poll(() => actions.at(-1)).toEqual({ type: "meeting.action", action: "dismiss_hint", target_event_id: 2 })
  publish({ event_id: 4, type: "action", action: "dismiss_hint", target_event_id: 2 })
  await up()
  await lens(/> Request hint/)
  await up()
  await lens(/> Hint history/)
  await up()
  await lens(/> Return to listening/)
  await press()
  await lens(/^Listening · REC[^\n]*\nDesign review[\s\S]*Double tap for home/)
  const frame = JSON.parse((await html.getAttribute("data-boxes"))!)
  expect(frame).toMatchObject([
    { containerName: "heading", xPosition: 24, yPosition: 20, isEventCapture: 1 },
    { containerName: "participant", yPosition: 20, isEventCapture: 0 },
    { containerName: "footer", isEventCapture: 0 },
  ])
  await expect(html).toHaveAttribute("data-mic", "on")
  expect(await html.getAttribute("data-stops")).toBeNull()
  await press()
  await lens(/Paused[\s\S]*> Resume listening/)
  await expect(html).toHaveAttribute("data-mic", "off")
  await down()
  await lens(/> End meeting/)
  await press()
  await lens(/End this meeting\?[\s\S]*> Cancel/)
  await press()
  await lens(/Paused[\s\S]*> Resume listening/)
  expect(endings).toBe(0)
  await press()
  await lens(/Listening · REC/)
  await press()
  await lens(/Paused/)
  await down()
  await lens(/> End meeting/)
  await press()
  await lens(/> Cancel/)
  await down()
  await lens(/> End meeting/)
  await press()
  await expect(page).toHaveURL(/\/meetings\/test\/report$/)
  expect(endings).toBe(1)
  await lens(/Meeting ended[\s\S]*Open the report on your phone[\s\S]*Double tap · Main menu/)
  await gesture(9)
  await expect(page).toHaveURL(/#\/meetings$/)
  await lens(/Today[\s\S]*Double tap · Integrations/)
})

test("phone stop flushes the last phrase and offers resume on the glasses", async ({ page }) => {
  await mockMeeting(page, { voiced: true, deviceStatus: true })
  const delivered = await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button", { name: "Start recording" }).click()
  await page.getByRole("button", { name: "Stop listening" }).click()
  await expect.poll(() => delivered.commits).toBe(1)
  const html = page.locator("html")
  await expect(html).toHaveAttribute("data-mic", "off")
  await expect(html).toHaveAttribute("data-lens", /Paused[\s\S]*> Resume listening[\s\S]*End meeting/)
})

test("G2 reveals a hint in words while its recording indicator stays readable", async ({ page }) => {
  await mockMeeting(page, { voiced: true, deviceStatus: true })
  await mockAudioSocket(page, "Which deadline works for everyone?")
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button", { name: "Start recording" }).click()
  const frames = await page.evaluateHandle(() => {
    const words: string[] = []
    document.documentElement.dataset.traceLens = "yes"
    window.addEventListener("lens-frame", event => words.push((event as CustomEvent<string>).detail))
    return words
  })
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-pcm", { detail: new Uint8Array(640 * 40) })))
  await expect(page.locator("html")).toHaveAttribute("data-lens", /Which deadline works for everyone\?/)
  const updates = (await frames.jsonValue()).filter(text => text.includes("Which"))
  expect(updates.some(text => text.includes("Which deadline") && !text.includes("everyone"))).toBe(true)
  expect(updates.every(text => text.includes("Listening"))).toBe(true)
})

test("home moves from fourth to fifth meeting and back without scrolling the heading", async ({ page }) => {
  await mockMeeting(page)
  const meetings = Array.from({ length: 5 }, (_, index) => ({
    id: String(index), title: "Meeting " + index, person_ids: [], goals: [], status: "draft",
    scheduled_at: new Date().toISOString(),
  }))
  await page.route("**/api/meetings", route => route.fulfill({ json: meetings }))
  await page.goto("/?simulator=1#/meetings")
  const root = page.locator("html")
  await expect(root).toHaveAttribute("data-lens", /1\/5/)
  for (const [direction, selected] of [[2, 2], [2, 3], [2, 4], [2, 5], [1, 4]]) {
    await page.evaluate(direction => window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: direction })),
      direction)
    await expect(root).toHaveAttribute("data-lens", new RegExp(selected + "/5"))
  }
  expect(await root.getAttribute("data-heading-upgrades")).toBeNull()
})

test("Telegram reply gestures keep live audio flowing and a swipe can end the meeting", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true})
  const audio = await mockAudioSocket(page)
  let sent = 0
  const item = {id:"note",name:"Sam",text:"Can we start?",revision:"r1",quick_replies:[{key:"yes",text:"Yes"}]}
  let ended = 0
  await page.route("**/api/meetings/test/end", route => { ended++; return route.fulfill({json:{}}) })
  await page.route("**/telegram-notifications/stream?*", route => route.fulfill({
    contentType:"text/event-stream", body:[item,{...item,id:"another",name:"Pat"}].map(n => "event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...n})+"\n\n").join(""),
  }))
  await page.route("**/note/options", route => route.fulfill({json:{id:"draft", options:["Later"]}}))
  await page.route("**/note/reply", route => {
    expect(route.request().postDataJSON()).toEqual({quick_reply:"yes",revision:"r1"})
    sent++
    return route.fulfill({json:{status:"sent"}})
  })
  await page.goto("/#/meetings/test/live")
  const html = page.locator("html")
  const gesture = (detail: number) => page.evaluate(detail => { window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})) },detail)
  const lens = (text: RegExp) => expect(html).toHaveAttribute("data-lens",text)
  await page.getByRole("button",{name:"Start recording"}).click()
  await lens(/Press to reply/)
  await gesture(2)
  await lens(/> Request hint/)
  await gesture(2)
  await lens(/> End meeting/)
  await gesture(0)
  await lens(/> Cancel/)
  await expect(html).toHaveAttribute("data-mic","on")
  await gesture(0)
  await gesture(1)
  await lens(/> Return to listening/)
  await gesture(0)
  await lens(/Press to reply/)
  await gesture(0)
  await lens(/> Yes/)
  await gesture(0)
  await lens(/Can we start\?[\s\S]*Yes[\s\S]*Swipe down\s+to undo/)
  await gesture(2)
  await lens(/> Yes/)
  expect(sent).toBe(0)
  await deliverUtterance(page)
  await expect.poll(() => audio.commits).toBe(1)
  await gesture(0)
  await expect.poll(() => sent,{timeout:10000}).toBe(1)
  await expect(html).toHaveAttribute("data-mic","on")
  expect(await html.getAttribute("data-stops")).toBeNull()
  await lens(/Telegram · Pat/)
  await gesture(2)
  await lens(/> Request hint/)
  await gesture(2)
  await lens(/> End meeting/)
  await gesture(0)
  await lens(/> Cancel/)
  await gesture(2)
  await lens(/> End meeting/)
  expect(ended).toBe(0)
  await expect(html).toHaveAttribute("data-mic","on")
  await gesture(0)
  await expect.poll(() => ended).toBe(1)
  await expect(html).toHaveAttribute("data-mic","off")
})

test("a Telegram card appears over the current hint and returning to the meeting restores it", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page,"Confirm the scope")
  let release!: () => void
  const hintVisible = new Promise<void>(resolve => { release = resolve })
  await page.route("**/telegram-notifications/stream?*",async route => {
    await hintVisible
    const item = {id:"queued",revision:"r",name:"Taylor",text:"Call?",quick_replies:[{key:"ok",text:"OK"}]}
    await route.fulfill({contentType:"text/event-stream",body:"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n"})
  })
  await page.route("**/queued/options",route => route.fulfill({status:503}))
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  await deliverUtterance(page)
  const html = page.locator("html")
  const lens = (text: RegExp) => expect(html).toHaveAttribute("data-lens",text)
  const gesture = (detail: number) => page.evaluate(detail => { window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})) },detail)
  await lens(/Confirm the scope/)
  release()
  await lens(/Telegram · Taylor[\s\S]*Call\?/)
  await expect(html).toHaveAttribute("data-mic","on")
  await gesture(0)
  await lens(/> OK/)
  await gesture(1)
  await lens(/> Back to meeting/)
  await gesture(0)
  await lens(/1 msg[\s\S]*Confirm the scope/)
  await gesture(2)
  await lens(/> Open Telegram/)
  await gesture(0)
  await lens(/> OK/)
  await expect(html).toHaveAttribute("data-mic","on")
})

test("failed Telegram delivery returns to recording and can be retried explicitly", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page)
  const item = {id:"failed",name:"Sam",text:"Call?",revision:"r",quick_replies:[{key:"ok",text:"OK"}]}
  let release!: () => void
  const queued = new Promise<void>(resolve => { release = resolve })
  let attempts = 0
  await page.route("**/telegram-notifications/stream?*",route => route.fulfill({
    contentType:"text/event-stream",body:"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n",
  }))
  await page.route("**/failed/options",route => route.fulfill({json:{id:"draft",options:[]}}))
  await page.route("**/failed/reply",async route => {
    attempts++
    await queued
    await route.fulfill({status:attempts === 1 ? 503 : 201,json:{}})
  })
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const root = page.locator("html")
  const lens = (pattern: RegExp) => expect(root).toHaveAttribute("data-lens",pattern)
  const gesture = (detail:number) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent("glasses-gesture",{detail}))
  },detail)
  await lens(/Press to reply/)
  await gesture(0)
  await lens(/> OK/)
  await gesture(0)
  await lens(/Tap to send/)
  await gesture(0)
  await lens(/Listening · REC[\s\S]*Design review/)
  await gesture(2)
  await lens(/> Request hint/)
  await gesture(1)
  await lens(/> Return to listening/)
  await gesture(0)
  await expect(root).toHaveAttribute("data-mic","on")
  release()
  await lens(/Delivery unconfirmed/)
  await gesture(2)
  await lens(/> Open Telegram/)
  await gesture(1)
  await lens(/> Return to listening/)
  await gesture(0)
  await expect(root).not.toHaveAttribute("data-lens",/Delivery unconfirmed|Return to listening/)
  await expect(root).toHaveAttribute("data-mic","on")
  await gesture(2)
  await lens(/> Open Telegram/)
  await gesture(0)
  await lens(/Delivery unconfirmed/)
  await gesture(0)
  await lens(/Listening · REC[\s\S]*Design review/)
  await expect.poll(() => attempts).toBe(2)
})

test("skipping a Telegram card advances to the next sender with the microphone on", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page)
  const items = ["Sam","Pat"].map(name => ({id:name,name,text:"Call?",revision:"r",quick_replies:[{key:"ok",text:"OK"}]}))
  let requestedSince = 0
  const openedAt = Date.now()
  await page.route("**/telegram-notifications/stream?*",route => {
    requestedSince = Date.parse(new URL(route.request().url()).searchParams.get("since")!)
    const beforeRecording = {...items[0],id:"older",name:"Earlier",sent_at:new Date(openedAt).toISOString()}
    return route.fulfill({contentType:"text/event-stream",body:[beforeRecording,...items].map(item=>"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n").join("")})
  })
  await page.route("**/Sam/options",route => route.fulfill({json:{id:"draft",options:[]}}))
  let dismissed = 0
  await page.route("**/Sam/dismiss",route => { dismissed++; return route.fulfill({json:{dismissed:true}}) })
  await page.goto("/#/meetings/test/live")
  const readyToRecord = Date.now()
  await page.getByRole("button",{name:"Start recording"}).click()
  const root = page.locator("html")
  const gesture = (detail:number) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent("glasses-gesture",{detail}))
  },detail)
  await expect(root).toHaveAttribute("data-lens",/Telegram · Sam/)
  expect(requestedSince).toBeGreaterThanOrEqual(readyToRecord)
  await gesture(0)
  await expect(root).toHaveAttribute("data-lens",/> OK/)
  await gesture(2)
  await expect(root).toHaveAttribute("data-lens",/> Skip message/)
  await gesture(0)
  await expect(root).toHaveAttribute("data-lens",/Telegram · Pat/)
  await expect(root).toHaveAttribute("data-mic","on")
  expect(dismissed).toBe(1)
})

test("long Telegram messages can be read before choosing a reply", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page)
  const item = {id:"long",name:"Sam",revision:"r",text:Array.from({length:9},(_,i) => "Line " + (i+1)).join("\n"),
    quick_replies:[{key:"ok",text:"OK"}]}
  await page.route("**/telegram-notifications/stream?*",route => route.fulfill({
    contentType:"text/event-stream",body:"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n",
  }))
  await page.route("**/long/options",route => route.fulfill({json:{id:"draft",options:[]}}))
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const root = page.locator("html")
  const lens = (pattern:RegExp) => expect(root).toHaveAttribute("data-lens",pattern)
  const gesture = (detail:number) => page.evaluate(detail => {
    window.dispatchEvent(new CustomEvent("glasses-gesture",{detail}))
  },detail)
  await lens(/Telegram · Sam/)
  await gesture(0)
  await lens(/1\/2[\s\S]*Line 1[\s\S]*Line 6/)
  await gesture(2)
  await lens(/2\/2[\s\S]*Line 7[\s\S]*Line 9/)
  await gesture(1)
  await lens(/1\/2[\s\S]*Line 1/)
  await gesture(0)
  await lens(/Reply to Sam[\s\S]*Line 1[\s\S]*> OK/)
  await gesture(0)
  await lens(/Queued for Sam[\s\S]*Line 1[\s\S]*OK/)
  await gesture(2)
  await lens(/Line 1[\s\S]*> OK/)
  await expect(root).toHaveAttribute("data-mic","on")
})

for (const locale of [
  { language: "en", offer: /Swipe up — voice · Double tap — menu/, prompt: /VOICE CALIBRATION[\s\S]*Tomorrow morning[\s\S]*Tap — record voice ·[\s\S]*Double tap — back/,
    recording: /VOICE CALIBRATION — \d{2}:\d{2}[\s\S]*Tomorrow morning[\s\S]*Tap — save sample ·[\s\S]*Double tap — cancel/,
    retry: /Swipe up — try again/, saved: /Voice calibrated[\s\S]*Tap — start meeting/, stop: "Stop listening" },
  { language: "ru", offer: /Вверх — голос · Дважды — меню/, prompt: /НАСТРОЙКА ГОЛОСА[\s\S]*Завтра утром[\s\S]*Нажать — записать голос ·[\s\S]*Дважды — назад/,
    recording: /НАСТРОЙКА ГОЛОСА — \d{2}:\d{2}[\s\S]*Завтра утром[\s\S]*Нажать — сохранить образец ·[\s\S]*Дважды — отменить/,
    retry: /Вверх — повторить настройку/, saved: /Образец голоса сохранён[\s\S]*Нажать — начать встречу/, stop: "Остановить прослушивание" },
]) {
  test(`the lens can open, cancel, reopen and record voice setup in ${locale.language}`, async ({page}) => {
    await mockMeeting(page, {deviceStatus: true})
    const audio = await mockAudioSocket(page)
    await page.addInitScript(language => localStorage.setItem("workspace.interface-language", language), locale.language)
    let sample: { sample_rate: number; audio: string; save_to_account?: boolean } | undefined
    await page.route("**/speaker-calibration", async route => {
      const payload = route.request().postDataJSON()
      sample = payload
      await route.fulfill({json: {type: "speaker.calibrated", request_id: payload.request_id}})
    })
    const gesture = (detail: number) => page.evaluate(
      detail => window.dispatchEvent(new CustomEvent("glasses-gesture", {detail})), detail,
    )
    const fillSample = () => page.evaluate(
      () => window.dispatchEvent(new CustomEvent("glasses-pcm", {detail: new Uint8Array(64000)})),
    )
    const lens = page.locator("html")
    await page.goto("/?simulator=1#/meetings/test/live")
    await expect(lens).toHaveAttribute("data-lens", locale.offer)
    await gesture(1)
    await expect(lens).toHaveAttribute("data-lens", locale.prompt)
    await expect(lens).not.toHaveAttribute("data-mic", "on")
    await gesture(9)
    await expect(lens).toHaveAttribute("data-lens", locale.offer)
    await gesture(1)
    await gesture(0)
    await expect(lens).toHaveAttribute("data-mic", "on")
    await expect(lens).toHaveAttribute("data-lens", locale.recording)
    await fillSample()
    await gesture(9)
    await expect(lens).toHaveAttribute("data-mic", "off")
    await expect(lens).toHaveAttribute("data-lens", locale.offer)
    expect(sample).toBeUndefined()
    await gesture(1)
    await gesture(0)
    await expect(lens).toHaveAttribute("data-mic", "on")
    await gesture(0)
    await expect(lens).toHaveAttribute("data-lens", locale.retry)
    expect(sample).toBeUndefined()
    await gesture(1)
    await gesture(0)
    await expect(lens).toHaveAttribute("data-mic", "on")
    await expect(lens).toHaveAttribute("data-lens", locale.recording)
    await fillSample()
    await gesture(0)
    await expect(lens).toHaveAttribute("data-lens", locale.saved)
    expect(sample?.sample_rate).toBe(16000)
    expect(Buffer.from(sample?.audio ?? "", "base64").length).toBeGreaterThanOrEqual(32000)
    expect(sample?.save_to_account).toBeUndefined()
    expect(audio.commits).toBe(0)
    await gesture(0)
    await expect(page.getByRole("button", {name: locale.stop})).toBeEnabled()
  })
}

test("voice setup displays the reading prompt and stops calibration after one minute", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page)
  await page.route("**/speaker-profile/reading-prompt?language=en", route=>route.fulfill({json:{
    language:"en",text:"Read this test paragraph.",can_save_profile:true,has_profile:false,
  }}))
  await page.route("**/speaker-calibration",route=>route.fulfill({json:{
    type:"speaker.calibrated",request_id:route.request().postDataJSON().request_id, saved_to_account:route.request().postDataJSON().save_to_account,
  }}))
  await page.clock.install()
  await page.goto("/#/meetings/test/live")
  await expect(page.getByText("Read this test paragraph.")).toBeVisible()
  await page.getByRole("checkbox",{name:"Save my voice for future meetings"}).check()
  await page.getByRole("button",{name:"Calibrate my voice"}).click()
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent("glasses-pcm",{detail:new Uint8Array(64000)})))
  await page.clock.fastForward(6000)
  await expect(page.getByRole("button",{name:"Save voice sample"})).toBeEnabled()
  await expect(page.locator("html")).toHaveAttribute("data-mic","on")
  await page.clock.fastForward(54000)
  await expect(page.getByRole("button",{name:"Record another sample"})).toBeEnabled()
  await expect(page.locator("html")).toHaveAttribute("data-mic","off")
})

test("the Russian interface requests a Russian voice sample with English conversation settings", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page)
  await page.addInitScript(() => localStorage.setItem("workspace.interface-language", "ru"))
  await page.route("**/speaker-profile/reading-prompt?language=ru", route=>route.fulfill({json:{
    language:"ru",text:"Текст для калибровки голоса.",can_save_profile:true,has_profile:false,
  }}))
  await page.goto("/#/meetings/test/live")
  await expect(page.getByText("Текст для калибровки голоса.")).toHaveAttribute("lang", "ru")
})

test("Telegram shows preparation and switches unread cards without stopping recording", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await mockAudioSocket(page)
  const items = ["Sam","Pat"].map(name=>({name,id:name,text:"Call?",revision:"r",quick_replies:[]}))
  await page.route("**/telegram-notifications/stream?*", route=>route.fulfill({
    contentType:"text/event-stream",body:items.map(i=>"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...i})+"\n\n").join(""),
  }))
  let release!: () => void
  const pending = new Promise<void>(resolve=>{release=resolve})
  await page.route("**/Sam/options", async route=>{await pending; await route.fulfill({json:{id:"draft",options:["Call later"]}})})
  await page.route("**/Pat/options",route=>route.fulfill({status:503}))
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const html=page.locator("html")
  const lens=(re:RegExp)=>expect(html).toHaveAttribute("data-lens",re)
  const gesture=(detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await lens(/Telegram · Sam/)
  await gesture(0)
  await lens(/Preparing replies/)
  await gesture(2)
  await gesture(2)
  await lens(/> Back to unread/)
  await gesture(0)
  await lens(/Telegram · Sam/)
  await gesture(2)
  await lens(/Telegram · Pat/)
  await gesture(2)
  await lens(/Telegram · Sam/)
  await gesture(1)
  await lens(/Telegram · Pat/)
  release()
  await gesture(0)
  await lens(/Reload replies/)
  await gesture(1)
  await gesture(1)
  await lens(/> Back to unread/)
  await gesture(0)
  await lens(/Telegram · Pat/)
  await gesture(1)
  await lens(/Telegram · Sam/)
  await gesture(0)
  await lens(/> Call later/)
  await expect(html).toHaveAttribute("data-mic","on")
})

test("local quiet audio replay",async ({page})=>{
  test.skip(!process.env.SILERO_FIXTURE, "requires a local 16 kHz mono PCM16 quiet speech fixture and a Silero-enabled build")
  test.setTimeout(60000)
  await mockMeeting(page,{deviceStatus:true})
  const audio=await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  await expect(page.locator("html")).toHaveAttribute("data-mic","on",{timeout:15000})
  const {readFileSync}=await import("node:fs")
  const wav=readFileSync(process.env.SILERO_FIXTURE!)
  const b=wav.subarray(wav.indexOf(Buffer.from("data"))+8)
  await page.evaluate(async encoded=>{
    const pcm=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))
    for(let i=0;i<pcm.length;i+=8192){
      window.dispatchEvent(new CustomEvent("glasses-pcm",{detail:pcm.subarray(i,i+8192)}))
      await new Promise(r=>setTimeout(r,16))
    }
  },b.toString("base64"))
  await page.getByRole("button",{name:"Stop listening"}).click()
  await expect(page.getByRole("button",{name:"Start recording"})).toBeEnabled()
  expect(audio.commits).toBeGreaterThan(0)
  expect(audio.bytes/32000).toBeGreaterThan(20)
  console.log("quiet replay",audio.commits,"packets",audio.bytes/32000,"seconds")
})

test("open unread Telegram messages from the glasses meetings list without recording",async ({page})=>{
  await mockMeeting(page,{deviceStatus:true})
  const scheduled_at=new Date().toISOString()
  await page.route("**/api/meetings",route=>route.fulfill({json:[1,2,3].map(id=>({
    id:String(id),title:"Meeting "+id,person_ids:[],goals:[],status:"draft",scheduled_at,
  }))}))
  const items=["Sam","Pat"].map(name=>({id:name,name,text:"Hello",revision:"r",quick_replies:[]}))
  await page.route("**/telegram-notifications/stream?*", route=>route.fulfill({
    contentType:"text/event-stream",body:items.map(item=>"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n").join(""),
  }))
  await page.goto("/?simulator=1#/meetings")
  const html=page.locator("html")
  const lens=(text:RegExp)=>expect(html).toHaveAttribute("data-lens",text)
  const gesture=(detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await lens(/Double tap · Integrations/)
  await gesture(2)
  await lens(/2\/3/)
  await gesture(9)
  await lens(/Telegram · 2/)
  await gesture(0)
  await lens(/Telegram · Sam/)
  await gesture(1)
  await lens(/Telegram · Pat/)
  await gesture(2)
  await lens(/Telegram · Sam/)
  await gesture(0)
  await lens(/Reply to Sam/)
  await gesture(1)
  await gesture(1)
  await lens(/> Back to unread/)
  await gesture(0)
  await lens(/Telegram · Sam/)
  await gesture(0)
  await lens(/Reply to Sam/)
  await gesture(1)
  await lens(/> Back to meetings/)
  await gesture(0)
  await lens(/2\/3[\s\S]*Double tap · Integrations/)
  await expect(html).not.toHaveAttribute("data-mic","on")
})

test("Telegram home keeps the glasses launch time and clears a card read on another device", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  const launch = Date.now()
  let handled = false
  const starts: string[] = []
  await page.route("**/telegram-notifications/stream?*",route => {
    const query = new URL(route.request().url()).searchParams
    starts.push(query.get("since") ?? "")
    const item = {id:"one",name:"Pat",text:"Call?",revision:"r",quick_replies:[]}
    const ids = handled ? [] : [item.id]
    const snapshot = "event: telegram.inbox\ndata: "+JSON.stringify({ids,connected:true})+"\n\n"
    const addition = handled ? "" : "event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n"
    return route.fulfill({contentType:"text/event-stream",body:snapshot+addition})
  })
  await page.goto("/?simulator=1#/meetings")
  const html = page.locator("html")
  const gesture = (detail:number) => page.evaluate(detail => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await expect(html).toHaveAttribute("data-lens",/Double tap · Integrations/)
  await gesture(9)
  await expect(html).toHaveAttribute("data-lens",/Telegram · 1/)
  await gesture(0)
  await expect(html).toHaveAttribute("data-lens",/Telegram · Pat/)
  await expect(html).not.toHaveAttribute("data-lens",/Swipe/)
  await gesture(2)
  await expect(html).toHaveAttribute("data-lens",/Telegram · Pat/)
  handled = true
  await expect(html).toHaveAttribute("data-lens",/No unread messages/)
  for (const input of [1,2]) {
    await gesture(input)
    await expect(html).toHaveAttribute("data-lens",/No unread messages[\s\S]*Double tap · Integrations/)
  }
  await gesture(9)
  await expect(html).toHaveAttribute("data-lens",/Telegram · 0/)
  await gesture(9)
  await expect(html).toHaveAttribute("data-lens",/Double tap · Integrations/)
  await gesture(9)
  await gesture(0)
  await expect.poll(() => starts.length).toBeGreaterThanOrEqual(3)
  await expect(html).toHaveAttribute("data-lens",/No unread messages/)
  expect(Date.parse(starts[0])).toBeGreaterThanOrEqual(launch)
  expect(new Set(starts).size).toBe(1)
})

test("home announces a new Telegram arrival once across stream replays", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  let incoming = false
  let deliveries = 0
  await page.route("**/telegram-notifications/stream?*",route => {
    const item = {id:"arrival",name:"Sam",text:"Hello",revision:"r",quick_replies:[]}
    let body = "event: telegram.inbox\ndata: "+JSON.stringify({ids:incoming ? [item.id] : []})+"\n\n"
    if (incoming) {
      deliveries++
      body += "event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n"
    }
    return route.fulfill({contentType:"text/event-stream",body})
  })
  await page.goto("/?simulator=1#/meetings")
  const root = page.locator("html")
  await expect(root).toHaveAttribute("data-lens",/Double tap · Integrations/)
  await expect(root).not.toHaveAttribute("data-lens",/New Telegram message/)
  incoming = true
  await expect(root).toHaveAttribute("data-lens",/New Telegram message/)
  const boxes = async () => JSON.parse((await root.getAttribute("data-boxes"))!)
  const header = (await boxes()).find((box:{containerName:string}) => box.containerName === "heading")
  const badge = (await boxes()).find((box:{containerName:string}) => box.containerName === "arrival")
  expect(badge.yPosition).toBe(header.yPosition)
  expect(badge.xPosition).toBeGreaterThanOrEqual(header.xPosition + header.width)
  await expect.poll(async () => (await boxes()).find((box:{containerName:string})=>box.containerName==="arrival").content).not.toBe(badge.content)
  await expect(root).not.toHaveAttribute("data-lens",/New Telegram message/,{timeout:8000})
  expect(deliveries).toBeGreaterThan(1)
  await page.evaluate(()=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:9})))
  await expect(root).toHaveAttribute("data-lens",/Telegram · 1/)
})

for (const mode of ["ready", "recording", "paused gesture", "paused action"]) {
  test("return to the glasses main menu from "+mode, async ({page}) => {
    await mockMeeting(page,{deviceStatus:true,voiced:true})
    const delivered = await mockAudioSocket(page)
    let ended = 0
    await page.route("**/meetings/test/end", route => {ended++;return route.fulfill({json:{}})})
    await page.goto("/?simulator=1#/meetings/test/live")
    const html=page.locator("html")
    const gesture=(detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
    await expect(html).toHaveAttribute("data-lens",/Tell participants · Tap — start[\s\S]*Double tap — (?:main )?menu/)
    if (mode !== "ready") {
      await page.getByRole("button",{name:"Start recording"}).click()
      await expect(html).toHaveAttribute("data-mic","on")
    }
    if (mode.startsWith("paused")) {
      await gesture(0)
      await expect(html).toHaveAttribute("data-lens",/Paused[\s\S]*Double tap · Main menu/)
    }
    if (mode === "paused action") {
      await gesture(1)
      await expect(html).toHaveAttribute("data-lens",/> Main menu/)
      await gesture(0)
    } else await gesture(9)
    await expect(page).toHaveURL(/#\/meetings$/)
    await expect(html).toHaveAttribute("data-lens",/Double tap · Integrations/)
    if (mode !== "ready") {
      await expect(html).toHaveAttribute("data-mic","off")
      expect(delivered.commits).toBe(1)
    }
    expect(ended).toBe(0)
  })
}

test("a main menu exit waits for a confirmed microphone stop", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true,voiced:true,rejectFirstStop:true})
  const delivered = await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const root = page.locator("html")
  const exit = () => page.evaluate(()=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:9})))
  await expect(root).toHaveAttribute("data-mic","on")
  await exit()
  await expect(root).toHaveAttribute("data-lens",/Microphone stop unconfirmed/)
  await expect(page).toHaveURL(/test\/live$/)
  expect(delivered.commits).toBe(0)
  await exit()
  await expect(page).toHaveURL(/#\/meetings$/)
  expect(delivered.commits).toBe(1)
})

test("unlinked Telegram leaves the master switch in the integrations menu", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await page.route("**/telegram-notifications/stream?*",route => route.fulfill({
    contentType:"text/event-stream",body:'event: telegram.inbox\ndata: {"ids":[],"connected":false}\n\n',
  }))
  await page.goto("/?simulator=1#/meetings")
  const root=page.locator("html")
  const gesture=(detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await expect(root).toHaveAttribute("data-lens",/Double tap · Integrations/)
  await gesture(9)
  await expect(root).toHaveAttribute("data-lens",/Notifications on glasses/)
  await gesture(0)
  await expect(root).not.toHaveAttribute("data-lens",/Telegram/)
  await gesture(9)
  await expect(root).toHaveAttribute("data-lens",/Double tap · Integrations/)
})

test("Telegram badge hides a queued reply before delivery and restores it on failure", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  const item={id:"queued",name:"Sam",text:"Call?",revision:"r",quick_replies:[{key:"ok",text:"OK"}]}
  const body=()=>'event: telegram.inbox\ndata: {"ids":["queued"],"connected":true}\n\n'
    +"event: telegram.message\ndata: "+JSON.stringify({alert:true,sent_at:new Date().toISOString(),...item})+"\n\n"
  await page.route("**/telegram-notifications/stream?*",route=>route.fulfill({contentType:"text/event-stream",body:body()}))
  await page.route("**/queued/options",route=>route.fulfill({json:{id:"draft",options:["OK"]}}))
  let release!: () => void
  const hold = new Promise<void>(resolve=>{release=resolve})
  let sending = false
  await page.route("**/queued/reply",async route=>{
    sending=true
    await hold
    await route.fulfill({status:503})
  })
  await page.goto("/?simulator=1#/meetings")
  const root=page.locator("html")
  const lens=(text:RegExp)=>expect(root).toHaveAttribute("data-lens",text)
  const gesture=(detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await lens(/Double tap · Integrations/)
  await gesture(9)
  await lens(/Telegram · 1/)
  await gesture(0)
  await lens(/Telegram · Sam/)
  await gesture(0)
  await lens(/> OK/)
  await gesture(0)
  await lens(/Tap to send/)
  await gesture(9)
  await lens(/Telegram · 0/)
  await expect.poll(()=>sending,{timeout:8000}).toBe(true)
  await lens(/Telegram · 0/)
  release()
  await lens(/Telegram · 1/)
})

test("Gmail reader and reply confirmation keep recording across replays and remote reads", async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  const audio = await mockAudioSocket(page)
  let readElsewhere = false
  let sendAttempts = 0
  let poll = 0
  await page.route("**/gmail-notifications/stream?*", route => {
    const records = [
      {id:"snapshot",subject:"Earlier",alert:false},
      {id:"live",subject:"Revised proposal",alert:++poll === 1},
    ]
    const ids = readElsewhere ? ["snapshot"] : records.map(mail=>mail.id)
    const membership = "event: gmail.inbox\ndata: "+JSON.stringify({ids,alertEligibleIds:ids,connected:true})+"\n\n"
    return route.fulfill({contentType:"text/event-stream",body: membership + records.filter(mail=>ids.includes(mail.id)).map(mail=>
      "event: gmail.message\ndata: "+JSON.stringify({...mail,name:"Alex",recipient:"alex@example.com",text:"Proposal attached",sent_at:new Date().toISOString()})+"\n\n").join("")})
  })
  await page.route("**/gmail-notifications/live", route=>route.fulfill({json:{body:"Can you sign on Friday?"}}))
  await page.route("**/live/options", route=>route.fulfill({json:{draft_id:"reply-draft",recipient:"team@example.com",options:["Friday works.","Next week?","Please clarify."]}}))
  await page.route("**/live/reply", route=>{sendAttempts++; return route.fulfill({json:{status:"sent"}})})
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const root = page.locator("html")
  const lens = (pattern:RegExp)=>expect(root).toHaveAttribute("data-lens",pattern)
  const gesture = (detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await lens(/Gmail · Alex[\s\S]*Revised proposal/)
  await gesture(0)
  await lens(/> Read original/)
  await gesture(0)
  await lens(/Can you sign on Friday/)
  await deliverUtterance(page)
  await expect.poll(()=>audio.commits).toBe(1)
  await gesture(0)
  await lens(/> Reply/)
  await gesture(0)
  await lens(/> Friday works/)
  await gesture(0)
  await lens(/team@example.com[\s\S]*Friday works/)
  readElsewhere = true
  await lens(/Listening · REC[\s\S]*Design review/)
  await expect(root).toHaveAttribute("data-mic","on")
  expect(await root.getAttribute("data-stops")).toBeNull()
  expect(sendAttempts).toBe(0)
})

for (const reducedMotion of ["reduce","no-preference"] as const) {
test("two provider counts and overlapping arrivals with reduced motion " + reducedMotion, async ({page}) => {
  await mockMeeting(page,{deviceStatus:true})
  await page.emulateMedia({reducedMotion})
  let enabled = true
  let changes = 0
  let incoming = false
  await page.route("**/notification-preferences", route=>{
    if (route.request().method()==="PATCH") {enabled = route.request().postDataJSON().enabled; changes++}
    return route.fulfill({json:{enabled}})
  })
  for (const provider of ["gmail","telegram"]) {
    let notified = false
    await page.route("**/"+provider+"-notifications/stream?*", route=>{
      const ids = incoming ? ["same-id"] : []
      const membership = {ids,connected:true,alertEligibleIds:enabled ? ids : [],notificationsEnabled:enabled}
      const item = {id:"same-id",name:"Alex",subject:"Plans",text:"Hello",quick_replies:[],alert:enabled && !notified,sent_at:new Date().toISOString()}
      if (incoming) notified = true
      const body = "event: "+provider+".inbox\ndata: "+JSON.stringify(membership)+"\n\n" +
        (incoming ? "event: "+provider+".message\ndata: "+JSON.stringify(item)+"\n\n" : "")
      return route.fulfill({contentType:"text/event-stream",body})
    })
  }
  await page.goto("/?simulator=1#/meetings")
  const root = page.locator("html")
  const lens = (pattern:RegExp)=>expect(root).toHaveAttribute("data-lens",pattern)
  const gesture = (detail:number)=>page.evaluate(detail=>window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await lens(/Double tap · Integrations/)
  incoming = true
  if (reducedMotion === "reduce") await lens(/Gmail \+ Telegram/)
  else {
    await lens(/New Gmail message/)
    const slot = async () => (JSON.parse((await root.getAttribute("data-boxes"))!) as {containerName:string; xPosition:number; width:number}[])
      .find(box => box.containerName === "arrival")
    const first = await slot()
    await lens(/New Telegram message/)
    const second = await slot()
    expect([second?.xPosition,second?.width]).toEqual([first?.xPosition,first?.width])
  }
  await gesture(9)
  await lens(/Telegram · 1[\s\S]*Gmail · 1[\s\S]*Notifications on glasses · On/)
  await gesture(2)
  await gesture(2)
  await lens(/> Notifications on glasses · On/)
  await gesture(0)
  await lens(/> Notifications on glasses · Off/)
  expect(changes).toBe(1)
  enabled = true
  await lens(/> Notifications on glasses · On/)
  await gesture(9)
  await expect(root).not.toHaveAttribute("data-lens",/New Gmail|New Telegram|Gmail \+ Telegram/)
})
}

test("native recording actions keep recording and confirm the selected action", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true, nativeLists:true})
  await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const html = page.locator("html")
  await expect(html).toHaveAttribute("data-mic","on")
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:2})))
  await expect(html).toHaveAttribute("data-native-rows",/Request hint.*End meeting.*Return to listening/)
  const select = (list:string,index:number) => page.evaluate(([containerName,currentSelectItemIndex]) =>
    window.dispatchEvent(new CustomEvent("glasses-list",{detail:{containerName,currentSelectItemIndex}})),[list,index] as const)
  await select("actions",1)
  await expect(html).toHaveAttribute("data-native-rows",/Cancel.*End meeting/)
  await select("confirm",0)
  await expect(html).toHaveAttribute("data-native-rows",/Request hint/)
  await select("actions",2)
  await expect(html).toHaveAttribute("data-lens",/Tap to pause/)
  await expect(html).toHaveAttribute("data-mic","on")
})

test("native Today list opens integrations and the fifth meeting by its SDK index", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true, nativeLists:true})
  const scheduled_at = new Date().toISOString()
  await page.route("**/api/meetings", route => route.fulfill({json: Array.from({length: 5}, (_, i) => ({
    id: String(i + 1), title: "Same title", person_ids: [], goals: [], status: "draft", scheduled_at,
  }))}))
  await page.goto("/#/meetings")
  const html = page.locator("html")
  const list = (eventType: number) => page.evaluate(eventType => window.dispatchEvent(new CustomEvent("glasses-list", {
    detail: {eventType, currentSelectItemIndex: 4, containerName: "meetings"},
  })), eventType)
  await expect(html).toHaveAttribute("data-native-rows", /Same title.*Same title.*Same title.*Same title.*Same title/)
  await list(9)
  await expect(html).toHaveAttribute("data-lens", /Back to meetings/)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture", {detail: 9})))
  await expect(html).toHaveAttribute("data-native-rows", /Same title/)
  await list(0)
  await expect(page).toHaveURL(/meetings\/5\/live$/)
})

for (const provider of ["telegram", "gmail"] as const) {
  test(`native inbox opens the selected ${provider} item and refreshes unread counts`, async ({ page }) => {
    await mockMeeting(page, { deviceStatus: true, nativeLists: true })
    let removed = false
    for (const service of ["telegram", "gmail"]) {
      await page.route(`**/${service}-notifications/stream?*`, route => {
        const ids = service === provider && !removed ? ["first", "second"] : []
        const event = (type: string, data: unknown) => `event: ${service}.${type}\ndata: ${JSON.stringify(data)}\n\n`
        const snapshot = event("inbox", { connected: true, ids })
        const messages = ids.map(id => event("message", {
          id, name: "Alex", text: id, subject: id, revision: "r", quick_replies: [], sent_at: new Date().toISOString(),
        }))
        return route.fulfill({ contentType: "text/event-stream", body: snapshot + messages.join("") })
      })
    }
    await page.route("**/gmail-notifications/second", route => route.fulfill({json:{body:"Second message"}}))
    let skipped = false
    await page.route("**/gmail-notifications/second/dismiss", route => {
      skipped = true
      return route.fulfill({json:{dismissed:true}})
    })
    await page.goto("/?simulator=1#/meetings")
    const html = page.locator("html")
    const back = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: 9 })))
    const select = (name: string, index: number) => page.evaluate(([containerName, currentSelectItemIndex]) =>
      window.dispatchEvent(new CustomEvent("glasses-list", { detail: { containerName, currentSelectItemIndex } })),
    [name, index] as const)
    await expect(html).toHaveAttribute("data-lens", /Double tap · Integrations/)
    await back()
    const label = provider === "gmail" ? "Gmail" : "Telegram"
    await expect(html).toHaveAttribute("data-native-rows", new RegExp(label + " · 2"))
    await select("integrations", provider === "gmail" ? 1 : 0)
    await expect(html).toHaveAttribute("data-native-rows", /Alex · first.*Alex · second/)
    await select(provider, 1)
    await expect(html).toHaveAttribute("data-lens", provider === "gmail" ? /second/ : /Reply to Alex[\s\S]*second/)
    if (provider === "gmail") {
      await expect(html).toHaveAttribute("data-native-rows", /Read original.*Reply.*Skip message.*Back to unread/)
      await select("mail-actions", 3)
      await expect(html).toHaveAttribute("data-native-rows", /Alex · second/)
      await select("gmail", 0)
      await expect(html).toHaveAttribute("data-native-rows", /Skip message/)
      await select("mail-actions", 2)
      await expect.poll(() => skipped).toBe(true)
    } else {
      await expect(html).toHaveAttribute("data-native-rows", /Skip message.*Back to unread/)
    }
    removed = true
    await expect(html).toHaveAttribute("data-lens", /No unread messages/)
    await back()
    await expect(html).toHaveAttribute("data-native-rows", new RegExp(label + " · 0"))
    await expect(html).not.toHaveAttribute("data-mic", "on")
  })
}
test("opened G2 hint keeps its page through speech, a newer hint and Telegram", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true})
  const first = Array.from({length: 9}, (_, i) => "Detail " + (i + 1)).join("\n")
  const audio = await mockAudioSocket(page, [first, "Second hint"])
  let release!: () => void
  const arrival = new Promise<void>(resolve => { release = resolve })
  await page.route("**/telegram-notifications/stream?*", async route => {
    await arrival
    const item = {id:"notification", revision:"r", name:"Taylor", text:"Call?", alert:true, sent_at:new Date().toISOString()}
    await route.fulfill({contentType:"text/event-stream",body:"event: telegram.message\ndata: " + JSON.stringify(item) + "\n\n"})
  })
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  const html = page.locator("html")
  const lens = (pattern: RegExp) => expect(html).toHaveAttribute("data-lens",pattern)
  const gesture = (detail: number) => page.evaluate(detail => window.dispatchEvent(new CustomEvent("glasses-gesture", {detail})),detail)
  await deliverUtterance(page)
  await lens(/Tap to expand/)
  await gesture(0)
  await lens(/1\/2[\s\S]*Detail 1/)
  await gesture(2)
  await lens(/2\/2[\s\S]*Detail 7/)
  await deliverUtterance(page)
  await expect.poll(() => audio.commits).toBe(2)
  await page.getByText("Spoken turn 2", {exact:false}).first().waitFor()
  release()
  await lens(/2\/2 · \+1[\s\S]*Detail 7/)
  await expect(html).toHaveAttribute("data-mic","on")
  await expect(html).not.toHaveAttribute("data-stops",/.+/)
  await gesture(9)
  await lens(/1 msg[\s\S]*Second hint[\s\S]*Tap to expand/)
  await gesture(2)
  await lens(/Open Telegram/)
  await gesture(1)
  await lens(/> Hint history/)
  await gesture(0)
  await lens(/> Second hint/)
  await gesture(2)
  await lens(/> Detail 1/)
  await gesture(0)
  await lens(/1\/2[\s\S]*Detail 1/)
  await expect(html).toHaveAttribute("data-mic","on")
})

test("an unopened G2 hint stays visible and can be reopened from the pause menu", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true})
  await mockAudioSocket(page, "Retained hint")
  await page.clock.install()
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button",{name:"Start recording"}).click()
  await deliverUtterance(page)
  const html = page.locator("html")
  const lens = (pattern: RegExp) => expect(html).toHaveAttribute("data-lens",pattern)
  const gesture = (detail: number) => page.evaluate(detail => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail})),detail)
  await lens(/Tap to expand/)
  await page.clock.fastForward(30_000)
  await lens(/Retained hint[\s\S]*Tap to expand/)
  await gesture(0)
  await lens(/1\/1[\s\S]*Retained hint/)
  await gesture(9)
  await lens(/Tap to pause/)
  await gesture(0)
  await lens(/Paused/)
  await gesture(1)
  await lens(/> Hint history/)
  await gesture(0)
  await lens(/> Retained hint/)
  await gesture(0)
  await lens(/1\/1[\s\S]*Retained hint/)
  await gesture(9)
  await lens(/Paused/)
  await expect(html).toHaveAttribute("data-mic","off")
})

test("Gmail preview offers retry and a direct exit to meetings during an outage", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true,nativeLists:true})
  const data = {id:"mail",name:"Sender",subject:"A recent login from a new device was detected on your account today",text:"Stored notification snippet",sent_at:new Date().toISOString()}
  await page.route("**/gmail-notifications/stream?*", route => route.fulfill({contentType:"text/event-stream",
    body:'event: gmail.inbox\ndata: {"connected":true,"ids":["mail"]}\n\nevent: gmail.message\ndata: '+JSON.stringify(data)+'\n\n'}))
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await page.route("**/gmail-notifications/mail", async route => {
    await pending
    await route.fulfill({status:503,json:{message:"Gmail unavailable"}})
  })
  await page.goto("/?simulator=1#/meetings")
  const html = page.locator("html")
  const back = () => page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:9})))
  const select = (containerName:string) => page.evaluate(containerName => window.dispatchEvent(new CustomEvent("glasses-list",{detail:{containerName,currentSelectItemIndex:0}})),containerName)
  await expect(html).toHaveAttribute("data-lens",/Double tap · Integrations/)
  await back()
  await expect(html).toHaveAttribute("data-native-rows",/Gmail · 1/)
  await select("integrations")
  await expect(html).toHaveAttribute("data-native-rows",/Sender/)
  await select("gmail")
  await expect(html).toHaveAttribute("data-lens",/Gmail - A recent login[^\n]*…[\s\S]*Loading full message…/)
  release()
  await expect(html).toHaveAttribute("data-lens",/Gmail - A recent login[^\n]*…[\s\S]*Preview[\s\S]*Gmail unavailable[\s\S]*Stored notification snippet[\s\S]*Tap to load full text[\s\S]*Double tap · Main menu/)
  await back()
  await expect(html).toHaveAttribute("data-lens",/Double tap · Integrations/)
})

test("the live feed renders only readable cards for empty and dismissed responses", async ({page}) => {
  await mockMeeting(page)
  await page.routeWebSocket("**/api/meetings/test/live", socket => {
    socket.onMessage(data => {
      if (typeof data !== "string" || JSON.parse(data).type !== "session.start") return
      for (const event of [
        {type:"session.resumed", session_id:"session"},
        {type:"response", event_id:1, transcript:" "},
        {type:"transcript.final", event_id:2, segments:[{speaker:"unknown", transcript:""}]},
        {type:"response", event_id:3, request_id:"hint_3", text:"Hidden hint"},
        {type:"action", event_id:4, action:"dismiss_hint", target_event_id:3},
        {type:"response", event_id:5, transcript:"Friday works."},
      ]) socket.send(JSON.stringify(event))
    })
  })
  await page.goto("/#/meetings/test/live")
  const cards = page.locator("section").filter({has:page.getByRole("heading",{name:"Transcript and hints"})}).locator("article")
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText("Friday works.")
})


test("signed-out Companion prompts for sign-in on the glasses", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true, signedOut:true})
  await page.goto("/?simulator=1#/app/auth")
  await expect(page.getByRole("heading", {name:"Enter your sign-in code"})).toBeVisible()
  await expect(page.locator("html")).toHaveAttribute("data-lens", /Sign in on your phone/)
})

test("web requests while paused and native menu requests while recording reach the lens", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true, nativeLists:true})
  await mockAudioSocket(page)
  const commands: string[] = []
  let publish!: (event: unknown) => void
  await page.routeWebSocket(/\/api\/meetings\/test\/live$/, socket => {
    publish = event => socket.send(JSON.stringify(event))
    socket.onMessage(data => {
      const message = JSON.parse(String(data))
      if (message.type === "session.start") {
        publish({type:"session.ready"})
        publish({type:"session.resumed"})
      } else if (message.action === "next_hint") {
        commands.push(message.action)
        publish({type:"response",event_id:commands.length,request_id:`hint_${commands.length}`,
          text:commands.length === 1 ? "Check the contract" : "Confirm delivery"})
      }
    })
  })
  await page.goto("/#/meetings/test/live")
  const html = page.locator("html")
  await page.getByRole("button",{name:"Start recording"}).click()
  await page.getByRole("button",{name:"Stop listening"}).click()
  await page.getByRole("button",{name:"Request hint"}).click()
  await expect(html).toHaveAttribute("data-lens", /Paused[\s\S]*Check the contract[\s\S]*Tap to expand/)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:0})))
  await expect(html).toHaveAttribute("data-lens", /Check the contract[\s\S]*Double tap to return/)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:9})))
  await page.getByRole("button",{name:"Start recording"}).click()
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-gesture",{detail:2})))
  await expect(html).toHaveAttribute("data-native-rows",/Request hint/)
  await page.evaluate(() => window.dispatchEvent(new CustomEvent("glasses-list",{
    detail:{containerName:"actions",currentSelectItemIndex:0},
  })))
  await expect(html).toHaveAttribute("data-lens", /Listening · REC[\s\S]*Confirm delivery[\s\S]*Tap to expand/)
  await expect(html).toHaveAttribute("data-mic","on")
  expect(commands).toHaveLength(2)
})

test("quick swipes each advance the selection in the meeting actions", async ({page}) => {
  await mockMeeting(page, {deviceStatus:true})
  await mockAudioSocket(page)
  await page.goto("/#/meetings/test/live")
  await page.getByRole("button", {name:"Start recording"}).click()
  const html = page.locator("html")
  await expect(html).toHaveAttribute("data-mic", "on")
  const swipe = (count: number) => page.evaluate(count => {
    for (let index = 0; index < count; index++) {
      window.dispatchEvent(new CustomEvent("glasses-gesture", { detail: 2 }))
    }
  }, count)
  await swipe(3)
  await expect(html).toHaveAttribute("data-lens", /> Return to listening/)
})

import { expect, test } from "@playwright/test"
import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"

// Run against the Vite dev server. Set E2E_PCM_FILE to raw 16 kHz mono PCM16LE
// speech, or E2E_DETERMINISTIC_STT=1 when the provider transcribes test audio.
test("record glasses audio, save a moment and replay its goal status", async ({ page, playwright, baseURL }) => {
  const fixture = process.env.E2E_PCM_FILE
  test.skip(!fixture && process.env.E2E_DETERMINISTIC_STT !== "1", "Requires speech PCM or a deterministic STT provider")
  const token = process.env.E2E_ACCESS_TOKEN
  if (!token) throw new Error("Set E2E_ACCESS_TOKEN to a dedicated backend test account session")
  const pcm = fixture ? await readFile(fixture) : Buffer.alloc(32_000)
  if (!fixture) {
    // The fixture STT accepts any voiced PCM. Silence is discarded before transmission.
    for (let sample = 0; sample < pcm.length / 2; sample++) {
      pcm.writeInt16LE(Math.round(4000 * Math.sin(2 * Math.PI * 220 * sample / 16000)), sample * 2)
    }
  }
  expect(pcm.length).toBeGreaterThan(0)
  expect(pcm.length).toBeLessThanOrEqual(1024 * 1024)
  expect(pcm.length % 2).toBe(0)

  const otherFixture = process.env.E2E_OTHER_PCM_FILE
  const other = otherFixture ? await readFile(otherFixture) : undefined
  const sample = process.env.E2E_CALIBRATION_PCM_FILE ? await readFile(process.env.E2E_CALIBRATION_PCM_FILE) : pcm
  if (other) {
    expect(fixture, "Set E2E_PCM_FILE to an owner utterance").toBeTruthy()
    expect(sample.length).toBeGreaterThanOrEqual(32_000)
    expect(sample.length).toBeLessThan(160_000)
    expect(sample.length % 2).toBe(0)
  }
  const api = await playwright.request.newContext({ baseURL, extraHTTPHeaders: { Authorization: `Bearer ${token}` } })
  let meetingPath: string | undefined
  try {
    const created = await api.post("/api/meetings", { data: {
      title: "E2E glasses " + randomUUID(), goals: ["Confirm the delivery date"], retain_transcript: true,
    } })
    expect(created.ok()).toBeTruthy()
    const { id } = await created.json() as { id: string }
    meetingPath = "/api/meetings/" + id

    // Replace the SDK hardware boundary. The real app still opens its display,
    // enables the mic, subscribes to PCM, and sends binary frames over its socket.
    await page.route("**/@evenrealities_even_hub_sdk.js*", route => route.fulfill({
      contentType: "application/javascript",
      body: `
        export class CreateStartUpPageContainer { constructor(value) { Object.assign(this, value) } }
        export const TextContainerProperty = CreateStartUpPageContainer
      export const ListContainerProperty = CreateStartUpPageContainer
      export const ListItemContainerProperty = CreateStartUpPageContainer
        export const TextContainerUpgrade = CreateStartUpPageContainer
        export const OsEventTypeList = { CLICK_EVENT: 0 }
        export const StartUpPageCreateResult = { success: 0 }
        let receive
        export async function waitForEvenAppBridge() {
          return {
            createStartUpPageContainer: async () => 0,
            textContainerUpgrade: async () => true,
            onEvenHubEvent(listener) {
              receive = listener
              return () => { receive = undefined }
            },
            async audioControl(enabled) {
              if (enabled) {
                const bytes = Uint8Array.from(atob(sessionStorage.getItem("test-microphone-pcm") || "${pcm.toString("base64")}"), char => char.charCodeAt(0))
                for (let offset = 0; offset < bytes.length; offset += 3200) {
                  receive({ audioEvent: { audioPcm: bytes.subarray(offset, offset + 3200) } })
                }
              }
              return true
            },
          }
        }
      `,
    }))
    await page.addInitScript(value => sessionStorage.setItem("workspace.account.session", value), token)
    const sessionResponse = page.waitForResponse(response => new URL(response.url()).pathname === meetingPath + "/live-sessions")
    await page.goto(`/#/meetings/${id}/live`)
    const { session_id } = await (await sessionResponse).json() as { session_id: string }
    if (other) {
      await page.evaluate(encoded => sessionStorage.setItem("test-microphone-pcm", encoded), sample.toString("base64"))
      await page.getByRole("button", { name: "Calibrate my voice" }).click()
      const calibration = page.waitForResponse(response => response.url().endsWith("/speaker-calibration"))
      await page.getByRole("button", { name: "Save voice sample" }).click()
      expect((await calibration).status()).toBe(200)
      await page.evaluate(() => sessionStorage.removeItem("test-microphone-pcm"))
    }
    await page.getByRole("button", { name: "Start recording" }).click()
    await page.getByRole("button", { name: "Stop listening" }).click()

    const saveMoment = page.getByRole("button", { name: "Save moment" })
    await expect(saveMoment).toBeVisible({ timeout: 75_000 })
    const history = await api.get(`${meetingPath}/live-sessions/${session_id}/events`)
    expect(history.ok()).toBeTruthy()
    type Event = { event_id: number; type: string; transcript?: string; segments?: {speaker: string; guest_tag?: number}[] }
    const events = await history.json() as Event[]
    const transcript = events.find(event => event.type === "transcript.final")?.transcript
    expect(transcript?.trim()).toBeTruthy()
    const turn = page.getByRole("article").filter({ has: saveMoment }).first()
    // Speaker labels separate transcript segments into individual paragraphs.
    await expect.poll(() => turn.locator("p").filter({has: page.locator("strong")}).evaluateAll(rows =>
      rows.flatMap(row => Array.from(row.childNodes)
        .filter(node => node.nodeType === Node.TEXT_NODE)
        .map(node => node.textContent?.trim())).filter(Boolean).join(" "),
    )).toBe(transcript!.trim())
    if (other) await expect(page.getByText(/^You ·/).first()).toBeVisible()
    await saveMoment.click()
    await expect(page.getByRole("button", { name: "Moment saved" })).toBeVisible()
    await page.getByRole("combobox").selectOption("achieved")
    await expect.poll(async () => {
      const meeting = await (await api.get(meetingPath!)).json() as { goals: { status: string }[] }
      return meeting.goals[0].status
    }).toBe("achieved")
    await page.reload()
    await expect(page.getByRole("button", { name: "Moment saved" })).toBeVisible()
    await expect(page.getByRole("combobox")).toHaveValue("achieved")
    if (other) {
      await page.evaluate(encoded => sessionStorage.setItem("test-microphone-pcm", encoded), other.toString("base64"))
      await page.getByRole("button", { name: "Start recording" }).click()
      await page.getByRole("button", { name: "Stop listening" }).click()
      const lastEvent = Math.max(...events.map(event => event.event_id))
      const latestGuest = async () => {
        const response = await api.get(`${meetingPath}/live-sessions/${session_id}/events`)
        expect(response.ok()).toBeTruthy()
        return (await response.json() as Event[]).filter(event => event.event_id > lastEvent && event.type === "transcript.final")
          .flatMap(event => event.segments ?? []).find(segment => segment.speaker === "other")?.guest_tag
      }
      await expect.poll(latestGuest, { timeout: 75_000 }).toBeGreaterThan(0)
      await expect(page.getByText(`Guest ${await latestGuest()} ·`, {exact:true}).first()).toBeVisible()
    }
    await page.getByRole("button", { name: "End meeting" }).click()
    await expect(page).toHaveURL(new RegExp(`/meetings/${id}/report$`))
  } finally {
    try {
      if (meetingPath) {
        // Ending drains any requests left by an interrupted run before deletion.
        const ended = await api.post(meetingPath + "/end")
        expect(ended.ok()).toBeTruthy()
        await expect.poll(async () => (await api.delete(meetingPath!)).status(), {
          timeout: 60_000, intervals: [500, 1000, 2000],
        }).toBe(200)
      }
    } finally {
      await api.dispose()
    }
  }
})

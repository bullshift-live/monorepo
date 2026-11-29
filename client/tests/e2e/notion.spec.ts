import { expect, test, type Page } from "@playwright/test"
import { mockWorkspace } from "./workspace-mock"

test.beforeEach(async ({page}) => {
  await page.context().route("https://fonts.googleapis.com/**", route => route.fulfill({contentType:"text/css", body:""}))
})

for (const companion of [true, false]) {
  test(`connect Notion, read a page and attach an individual document (${companion ? "companion" : "web"})`, async ({
    page,
  }) => {
    const root = companion ? "/?simulator=1#" : "/#"
    let connected = false
    const meeting = {
      id: "meeting",
      title: "Planning",
      person_ids: [],
      goals: [{ text: "Plan" }],
      type: "negotiation",
      status: "draft",
      instructions: "",
    }
    const pages = ["Cedar", "Budget"].map((title) => ({
      id: title,
      title,
      kind: "document",
      origin: "notion",
      source_url: "https://www.notion.so/" + title.toLowerCase(),
      enabled: true,
      status: "ready",
      passage_count: 1,
    }))
    let selected: string[] = []
    const callback = "https://callback.example.test/api/integrations/notion/callback"
    const authUrl =
      "https://api.notion.com/v1/oauth/authorize?" + new URLSearchParams({ state: "fixture", redirect_uri: callback })
    const install = (target: Page) =>
      mockWorkspace(target, (path, route) => {
        const request = route.request()
        if (path.endsWith("/auth/browser-handoff"))
          return route.fulfill({
            json: { code: "HAND-OFF1-CODE", expires_at: new Date(Date.now() + 300000).toISOString() },
          })
        if (path.endsWith("/notion/start")) return route.fulfill({ json: { authorization_url: authUrl } })
        if (path.endsWith("/notion/complete")) {
          expect(request.postDataJSON().code).toBe("0123456789ABCDEF")
          connected = true
          return route.fulfill({ json: { connected } })
        }
        if (path.endsWith("/integrations/notion")) {
          if (request.method() === "DELETE") connected = false
          return route.fulfill({ json: { connected, configured: true, status: connected ? "ready" : null } })
        }
        if (path === "/api/knowledge") return route.fulfill({ json: { items: connected ? pages : [] } })
        if (path === "/api/knowledge/Cedar")
          return route.fulfill({
            json: {
              ...pages[0],
              source_url: "https://www.notion.so/cedar",
              passages: [{ text: "Delivery reserve is 47 days" }],
            },
          })
        if (path === "/api/meetings") return route.fulfill({ json: [meeting] })
        if (path === "/api/meetings/meeting") return route.fulfill({ json: meeting })
        if (path.endsWith("/knowledge-sources")) {
          if (request.method() === "PUT") selected = request.postDataJSON().ids
          return route.fulfill({ json: { ids: selected } })
        }
      })
    await install(page)
    await page
      .context()
      .route(authUrl, (route) =>
        route.fulfill({ contentType: "text/html", body: '<a href="' + callback + '">Allow selected pages</a>' }),
      )
    await page
      .context()
      .route(callback, (route) =>
        route.fulfill({
          contentType: "text/html",
          body:
            '<script>window.opener.postMessage({type:"bullshift.notion.confirm",state:"fixture",code:"0123456789ABCDEF"},' +
            JSON.stringify(new URL(page.url()).origin) +
            ")</script>",
        }),
      )
    await page.goto(root + "/settings/integrations")
    const row = page.getByRole("region", { name: "Notion", exact: true })
    let browser = page
    if (companion) {
      await row.getByRole("button", { name: "Connect Notion" }).click()
      await expect(row.getByText("HAND-OFF1-CODE")).toBeVisible()
      expect(page.context().pages()).toHaveLength(1)
      browser = await page.context().newPage()
      await install(browser)
      await browser.goto(
        (await row.getByRole("link", { name: "Open integrations in browser" }).getAttribute("href")) as string,
      )
    }
    const browserRow = browser.getByRole("region", { name: "Notion", exact: true })
    await browserRow.getByRole("button", {name:/Notion.*Not connected/}).click()
    for (const label of ["Reads", "Access", "On the lens"]) await expect(browserRow.locator("dt").filter({hasText:label})).toBeVisible()
    const opened = browser.waitForEvent("popup")
    await browserRow.getByRole("button", { name: "Connect Notion" }).click()
    const consent = await opened
    await expect(consent).toHaveURL(authUrl)
    await consent.evaluate(() =>
      window.opener.postMessage({ type: "bullshift.notion.confirm", state: "fixture", code: "AAAAAAAAAAAAAAAA" }, "*"),
    )
    await consent.getByRole("link", { name: "Allow selected pages" }).click()
    await expect(browserRow.getByRole("button", { name: "Disconnect Notion" })).toBeVisible()
    await expect.poll(() => consent.isClosed()).toBe(true)
    await expect(row.getByRole("button", { name: "Disconnect Notion" })).toBeVisible({ timeout: 15_000 })
    await browserRow.getByText("View indexed pages").click()
    await expect(browserRow.getByRole("link", {name:"Budget"})).toHaveAttribute("href","https://www.notion.so/budget")
    const again = browser.waitForEvent("popup")
    await browserRow.getByRole("button", {name:"Choose shared pages"}).click()
    const chooser = await again
    await expect(chooser).toHaveURL(authUrl)
    await chooser.getByRole("link", {name:"Allow selected pages"}).click()
    await expect.poll(() => chooser.isClosed()).toBe(true)
    await page.goto(root + "/knowledge")
    await page.getByRole("button", { name: /Cedar/ }).click()
    await expect(page.getByText("Delivery reserve is 47 days")).toBeVisible()
    await expect(page.getByRole("link", { name: "Open in Notion" })).toHaveAttribute(
      "href",
      "https://www.notion.so/cedar",
    )
    await page.goto(root + "/meetings/meeting/edit")
    await page.getByRole("button", { name: "Add material", exact: true }).click()
    await page.getByRole("button", { name: "Add from knowledge base" }).click()
    await page.getByRole("checkbox", { name: /Cedar.*Notion/ }).check()
    await page.getByRole("button", { name: "Save draft" }).click()
    await expect.poll(() => selected).toEqual(["Cedar"])
    await page.goto(root + "/meetings/meeting/edit")
    await expect(page.getByRole("button", { name: "Remove Cedar" })).toBeVisible()
    await expect(page.getByRole("button", { name: "Remove Budget" })).toHaveCount(0)
  })
}

test("restart Notion consent from a resumed confirmation form", async ({ page }) => {
  let awaiting = true
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/notion/start")) {
      awaiting = false
      return route.fulfill({ json: { authorization_url: "https://api.notion.com/v1/oauth/authorize?state=fresh" } })
    }
    if (path.endsWith("/integrations/notion")) {
      return route.fulfill({ json: { configured: true, connected: false, awaiting_confirmation: awaiting } })
    }
  })
  await page.context().route("https://api.notion.com/**", (route) => route.fulfill({ body: "Notion fixture" }))
  await page.goto("/#/settings/integrations")
  const row = page.getByRole("region", { name: "Notion", exact: true })
  const code = row.getByLabel("Confirmation code from Notion sign-in")
  await code.fill("0123456789ABCDEF")
  await row.getByRole("button", { name: "Start again" }).click()
  await expect(code).toBeHidden()
  await row.getByText("Enter confirmation code manually").click()
  await expect(code).toBeVisible()
  await expect(code).toHaveValue("")
  await expect(row.getByRole("link", { name: "Choose pages in Notion" })).toHaveAttribute("href", /state=fresh$/)
  await expect(row.getByRole("button", { name: "Cancel" })).toBeVisible()
})

test("Notion shows progress and retries an interrupted popup navigation", async ({ page }) => {
  const authorize = "https://api.notion.com/v1/oauth/authorize?state=retry"
  let release!: () => void
  const pending = new Promise<void>(resolve => { release = resolve })
  await mockWorkspace(page, (path, route) => {
    if (path.endsWith("/integrations/notion")) return route.fulfill({json:{configured:true,connected:false}})
    if (path.endsWith("/notion/start")) {
      return pending.then(() => route.fulfill({json:{authorization_url:authorize}}))
    }
  })
  let attempts = 0
  await page.context().route(authorize, route => ++attempts === 1 ? route.abort("aborted")
    : route.fulfill({contentType:"text/html",body:"Select Notion pages"}))
  await page.goto("/#/settings/integrations")
  const row = page.getByRole("region", {name:"Notion",exact:true})
  const opened = page.waitForEvent("popup")
  await row.getByRole("button", {name:"Connect Notion"}).click()
  const first = await opened
  await expect(first.getByRole("heading")).toHaveText("Opening Notion…")
  release()
  await expect.poll(() => attempts).toBe(1)
  const retried = page.waitForEvent("popup")
  await row.getByRole("link",{name:"Choose pages in Notion"}).click()
  const second = await retried
  await expect(second.getByText("Select Notion pages")).toBeVisible()
  await expect.poll(() => first.isClosed()).toBe(true)
})

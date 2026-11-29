import { expect, test } from "@playwright/test"

test.describe("production public HTML", () => {
  test.skip(process.env.E2E_STATIC_WEB !== "1", "Requires the production web container")
  test.use({ javaScriptEnabled: false })

  test("the landing and policy are readable with JavaScript disabled", async ({ page }) => {
    const landing = await page.goto("/")
    expect(landing?.status()).toBe(200)
    await expect(page).toHaveTitle("Bullshift · Negotiation assistant for Even G2")
    await expect(page.getByRole("heading", { level: 1, name: "Know who you’re negotiating with." })).toBeVisible()
    await expect(page.getByText(/cites sources when available/)).toBeVisible()
    await expect(page.getByText("Ask what changes after tonight.", { exact: true })).toBeVisible()
    await expect(page.getByText("No source, no hint.", { exact: true })).toHaveCount(0)
    await expect(page.getByRole("link", { name: "Sign in", exact: true })).toHaveAttribute("href", "/auth")
    expect(await page.locator("img").first().evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0)
    const policyResponse = page.waitForResponse(response => new URL(response.url()).pathname === "/privacy")
    await page.getByRole("contentinfo").getByRole("link", { name: "Privacy Policy" }).click()
    expect((await policyResponse).status()).toBe(200)
    await expect(page).toHaveTitle("Privacy Policy · Bullshift")
    await expect(page.getByRole("heading", { level: 1, name: "Privacy Policy" })).toBeVisible()
    await expect(page.getByText("including the Limited Use requirements")).toBeVisible()
    await expect(page.locator("link[rel=canonical]")).toHaveAttribute("href", "https://bullshift.live/privacy")
  })
})

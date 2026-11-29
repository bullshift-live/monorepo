import type { Page, Route } from "@playwright/test"

export async function mockWorkspace(page: Page, respond: (path: string, route: Route) => Promise<void> | undefined) {
  await page.addInitScript(() => sessionStorage.setItem("workspace.account.session", "test-token"))
  await page.route("**/api/**", route => {
    const path = new URL(route.request().url()).pathname
    const response = respond(path, route)
    if (response) return response
    if (path === "/api/me") return route.fulfill({ json: {
      id: "test", name: "Test", email: null,
      preferences: { language: "en", hint_frequency: "normal", hint_types: [], retain_transcript: false },
    } })
    if (path.endsWith("/connections")) return route.fulfill({ json: { connections: [] } })
    if (path.endsWith("/mcp-sources")) return route.fulfill({ json: { sources: [] } })
    if (/^\/api\/people\/[^/]+\/materials$/.test(path)) return route.fulfill({ json: { offset: 0, items: [], next_offset: null } })
    if (path.endsWith("/briefing")) return route.fulfill({ json: { status: "not_started" } })
    return route.fulfill({ json: [] })
  })
}

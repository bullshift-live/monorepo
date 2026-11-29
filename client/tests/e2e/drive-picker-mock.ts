import type { Page } from "@playwright/test"

export async function mockPicker(page: Page) {
  await page.addInitScript(() => {
    let count = 0
    class PickerBuilder {
      private callback?: (event: object) => void
      setDeveloperKey() { return this }
      setAppId() { return this }
      setOAuthToken() { return this }
      addView() { return this }
      setCallback(fn: (event: object) => void) { this.callback = fn; return this }
      build() { return { dispose() {}, setVisible: () => this.callback?.(++count === 1 ?
        { action: "picked", docs: [{ id: "file", name: "Proposal", resourceKey: "resource" }] } : { action: "cancel" }) } }
    }
    Object.assign(window, { google: { picker: { PickerBuilder, View: class { setMimeTypes() {} }, ViewId: { DOCS: "docs" } },
      accounts: { oauth2: { initTokenClient: (options: { callback: (data: object) => void }) =>
        ({ requestAccessToken: () => options.callback({ access_token: "temporary" }) }) } } } })
  })
}

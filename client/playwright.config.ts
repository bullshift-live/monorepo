import { defineConfig } from "@playwright/test"

export default defineConfig({
  testDir: "tests/e2e",
  workers: 1,
  timeout: 120_000,
  use: {
    baseURL: process.env.E2E_BASE_URL || "http://localhost:5173",
    launchOptions: { executablePath: process.env.E2E_CHROMIUM_PATH },
  },
})

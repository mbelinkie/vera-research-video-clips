import { webOrigin, webPort } from "./tests/e2e/web-origin.ts";
import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/e2e",
  fullyParallel: true,
  reporter:
    process.env.VERA_WORKSPACE_BROWSER_REPORT === "1"
      ? [["line"], ["html", { open: "never" }]]
      : undefined,
  retries: 0,
  workers: process.env.CI ? 1 : undefined,
  use: {
    baseURL: webOrigin,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev:web -- --host 127.0.0.1",
    env: { WEB_PORT: webPort },
    url: webOrigin,
    reuseExistingServer: !process.env.CI,
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});

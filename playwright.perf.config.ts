import { defineConfig, devices } from "@playwright/test";

export default defineConfig({
  testDir: "./tests/perf",
  testMatch: "research-perf.spec.ts",
  fullyParallel: false,
  workers: 1,
  retries: 0,
  timeout: 300_000,
  use: {
    baseURL: "http://127.0.0.1:43118",
    trace: "off",
    screenshot: "off",
    video: "off",
    actionTimeout: 30_000,
    navigationTimeout: 30_000,
  },
  webServer: {
    // The runner builds dist/web before launching this dedicated config.
    command:
      "node node_modules/vite/bin/vite.js preview --config apps/web/vite.config.ts --host 127.0.0.1 --port 43118 --strictPort",
    url: "http://127.0.0.1:43118",
    reuseExistingServer: false,
    env: { VERA_RUNTIME_MODE: "", VITE_MANAGED_RESEARCH: "false", TZ: "UTC" },
  },
  projects: [
    {
      name: "chromium",
      use: {
        ...devices["Desktop Chrome"],
        viewport: { width: 1280, height: 800 },
        deviceScaleFactor: 1,
        headless: true,
        locale: "en-US",
        timezoneId: "UTC",
        serviceWorkers: "block",
      },
    },
  ],
});

import { defineConfig } from "@playwright/test";

// The Chrome extension saving a whole page (#905), in real Chromium on
// synthetic pages. Each test owns its browser, so they run side by side; CI
// also splits them with --shard. No Research server is needed.
export default defineConfig({
  testDir: "./apps/chrome-extension/test/browser",
  testMatch: "*.spec.ts",
  outputDir: "test-results/long-page",
  fullyParallel: true,
  forbidOnly: !!process.env.CI,
  retries: 0,
  workers: Number(process.env.VERA_LONG_PAGE_WORKERS) || 2,
  timeout: 90_000,
  use: { trace: "off", screenshot: "off", video: "off" },
});

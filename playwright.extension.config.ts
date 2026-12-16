import { defineConfig, devices } from "@playwright/test";

// Real-Chrome extension capture specs. Unlike playwright.config.ts this starts
// no web server: the disposable managed fixture
// (tests/e2e/extension-managed-fixture.ts) already owns 127.0.0.1:43112, and
// both would otherwise claim that port when CI is set.
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "extension.spec.ts",
  fullyParallel: false,
  retries: 0,
  workers: 1,
  use: { baseURL: "http://127.0.0.1:43112" },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
});

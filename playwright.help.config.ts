import { defineConfig, devices } from "@playwright/test";

/** Help beside the running app (#840). `npm run test:help` builds and runs it. */
export default defineConfig({
  testDir: "./tests/help",
  fullyParallel: true,
  retries: 0,
  workers: process.env.CI ? 1 : 3,
  timeout: 90_000,
  use: { trace: "retain-on-failure" },
  projects: [{ name: "help", use: { ...devices["Desktop Chrome"] } }],
});

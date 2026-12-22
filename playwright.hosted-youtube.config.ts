import { defineConfig, devices } from "@playwright/test";

// Build dist/web first with VERA_RUNTIME_MODE empty, VITE_BROWSER_AUTH=false
// and VITE_MANAGED_RESEARCH=false. Never substitute a Vite dev server here.
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "research-catalog.spec.ts",
  grep: /Research #489 hosted YouTube CSP permits only required scripts$/,
  fullyParallel: false,
  workers: 1,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:43179",
    bypassCSP: false,
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
  webServer: {
    command:
      "node node_modules/vite/bin/vite.js preview --config apps/web/vite.config.ts --host 127.0.0.1 --port 43179 --strictPort",
    url: "http://127.0.0.1:43179",
    reuseExistingServer: false,
    env: {
      VERA_RUNTIME_MODE: "",
      VITE_MANAGED_RESEARCH: "false",
      VITE_BROWSER_AUTH: "false",
    },
  },
  projects: [
    { name: "chromium-hosted-youtube", use: { ...devices["Desktop Chrome"] } },
  ],
});

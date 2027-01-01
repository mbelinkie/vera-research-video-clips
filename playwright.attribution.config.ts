import { defineConfig, devices } from "@playwright/test";

// Run Sources attribution and Find capture eligibility with a synthetic signed-in
// browser session. The ordinary catalog suite uses development bearer mode,
// which deliberately does not infer a user ID from the credential string.
export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: "research-catalog.spec.ts",
  grep: /RS#292 exact imported Library view|#1217|Sources creator attribution and scoped roster|Find wraps, seeks and scrolls without changing capture|Find highlights and seeks both Cyrillic transcript occurrences|notices a newly arrived source and dates it today|#714 finished captions appear in the open source|#566 web Library export|#825 Open source on the Web|#826 View in Library opens the exact clip just logged \(Web\)$|#825 edits to a clip opened from Library|Sources standalone toolbar is compact and responsive \(Web\)$|#852 no leftover interface|#8(19|20) .* \(Web\)$/,
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: "http://127.0.0.1:43178",
    trace: "retain-on-failure",
  },
  webServer: {
    command: "npm run dev:web -- --host 127.0.0.1 --port 43178",
    env: { VITE_BROWSER_AUTH: "true" },
    url: "http://127.0.0.1:43178",
    reuseExistingServer: false,
  },
  projects: [
    { name: "chromium-attribution", use: { ...devices["Desktop Chrome"] } },
  ],
});

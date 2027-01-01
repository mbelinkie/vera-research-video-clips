import { createHash, createPublicKey, generateKeyPairSync } from "node:crypto";
import { defineConfig, devices } from "@playwright/test";

// Playwright reloads this config in workers. Share the disposable key so the
// browser pins the same certificate key as the loopback server.
const fixtureKey = (process.env.VERA_BROWSER_AUTH_FIXTURE_KEY ??=
  generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
    type: "pkcs8",
    format: "pem",
  }));
const fixturePin = createHash("sha256")
  .update(createPublicKey(fixtureKey).export({ type: "spki", format: "der" }))
  .digest("base64");

export default defineConfig({
  testDir: "./tests/e2e",
  testMatch: [
    "browser-auth.spec.ts",
    "hand-found-faults.spec.ts",
    "project-closure.spec.ts",
  ],
  fullyParallel: false,
  retries: 0,
  use: {
    baseURL: "https://127.0.0.1:43177",
    ignoreHTTPSErrors: true,
    trace: "retain-on-failure",
  },
  webServer: {
    command: "node --import tsx tests/e2e/browser-auth-server.ts",
    url: "https://127.0.0.1:43177",
    ignoreHTTPSErrors: true,
    reuseExistingServer: false,
    timeout: 120000,
  },
  projects: [
    {
      name: "chromium-auth",
      use: {
        ...devices["Desktop Chrome"],
        // Repeated certificate-error callbacks can exhaust Chromium's reload
        // retries (#1277). Accept this fixture's key during TLS verification.
        launchOptions: {
          args: [`--ignore-certificate-errors-spki-list=${fixturePin}`],
        },
      },
    },
  ],
});

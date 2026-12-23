import { defineConfig } from "@playwright/test";
import { fileURLToPath } from "node:url";
import playback from "../../../playwright.playback.config.ts";

/**
 * The playback budget's own config with longer waits, for the before and after
 * comparison only: `main` blocks for longer than the normal waits allow. Waits
 * are not part of any measurement, and both builds use this same file.
 */
const root = fileURLToPath(new URL("../../../", import.meta.url));
const { webServer } = playback;
if (!webServer || Array.isArray(webServer))
  throw new Error("Expected one web server");
export default defineConfig({
  ...playback,
  testDir: root + "tests/perf",
  timeout: 1_500_000,
  expect: { timeout: 120_000 },
  use: { ...playback.use, actionTimeout: 180_000 },
  webServer: { ...webServer, cwd: root },
});

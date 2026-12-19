import { defineConfig } from "@playwright/test";
import perf from "./playwright.perf.config.ts";

export default defineConfig({
  ...perf,
  testMatch: "research-images.spec.ts",
  timeout: 600_000,
  webServer: {
    ...perf.webServer!,
    cwd: process.env.VERA_IMAGE_PREVIEW_ROOT ?? process.cwd(),
  },
});

import { defineConfig } from "@playwright/test";
import perf from "./playwright.perf.config.ts";

export default defineConfig({
  ...perf,
  testMatch: "research-playback.spec.ts",
  timeout: 300_000,
});

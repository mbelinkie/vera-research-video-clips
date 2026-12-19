import { defineConfig } from "@playwright/test";
import perf from "./playwright.perf.config.ts";

export default defineConfig({
  ...perf,
  testMatch: "research-soak.spec.ts",
  timeout: 1_800_000,
});

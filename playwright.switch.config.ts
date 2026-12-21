import { defineConfig } from "@playwright/test";
import perf from "./playwright.perf.config.ts";

export default defineConfig({
  ...perf,
  testMatch: "research-switch.spec.ts",
  timeout: 600_000,
});

import { defineConfig } from "@playwright/test";
import perf from "./playwright.perf.config.ts";

export default defineConfig({
  ...perf,
  testMatch: "research-images.spec.ts",
  timeout: 600_000,
});

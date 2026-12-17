import { defineConfig } from "@playwright/test";
import perf from "./playwright.perf.config.ts";

// Independent from the original #481 workload and baseline.
export default defineConfig({
  ...perf,
  testMatch: "research-refresh.spec.ts",
  timeout: 600_000,
});

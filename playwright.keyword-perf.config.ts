import { defineConfig } from "@playwright/test";
import base from "./playwright.perf.config.ts";
import { isAbsolute } from "node:path";

const outDir = process.env.VERA_KEYWORD_PERF_PREVIEW_DIR;
if (
  !outDir ||
  !isAbsolute(outDir) ||
  !/^\/tmp\/[a-zA-Z0-9_./-]+$/u.test(outDir)
)
  throw new Error(
    "Use an explicit disposable Linux-local production build directory.",
  );

export default defineConfig({
  ...base,
  testMatch: "research-keyword-perf.spec.ts",
  webServer: {
    ...base.webServer,
    command: `node node_modules/vite/bin/vite.js preview --config apps/web/vite.config.ts --host 127.0.0.1 --port 43118 --strictPort --outDir ${outDir}`,
    url: "http://127.0.0.1:43118",
    reuseExistingServer: false,
  },
});

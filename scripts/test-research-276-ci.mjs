// Requires the built web app and locked Chromium (both provided by Check).
// The existing auth server creates a fresh PGlite catalog and fake IdP.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { suiteTitle, verifyResearch276Report } from "./research-276-report.mjs";

assert.equal(process.argv.length, 2, "Unexpected arguments");
const temp = mkdtempSync(join(tmpdir(), "vera-276-ci-"));
const report = join(temp, "report.json");
try {
  const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: report };
  // Never inherit a native database selection in this PGlite-only runner.
  delete env.VERA274_NATIVE;
  delete env.VERA48_TEST_PG_URL;
  const args = [
    "node_modules/@playwright/test/cli.js",
    "test",
    "--config",
    "playwright.auth.config.ts",
    "--grep",
    suiteTitle,
    "--workers=1",
    "--reporter=line,json",
  ];
  console.log("COMMAND:", process.execPath, JSON.stringify(args));
  const result = spawnSync(process.execPath, args, { env, stdio: "inherit" });
  assert.ifError(result.error);
  assert.equal(result.status, 0, "Live arrivals browser command failed");
  const receipts = verifyResearch276Report(
    JSON.parse(readFileSync(report, "utf8")),
    result.status,
  );
  for (const receipt of receipts)
    console.log("EVIDENCE live-arrivals", JSON.stringify(receipt));
  console.log(
    "Research #276: all four named chromium-auth cases passed; three timing receipts verified.",
  );
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// Requires the built web app and locked Chromium (both provided by Check).
// The existing auth server creates a fresh PGlite catalog and fake IdP.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { verifyResearch276Report } from "./research-276-report.mjs";
import {
  getNamedCheck,
  namedBrowserArgs,
  namedBrowserEnv,
} from "./named-browser-checks.mjs";

assert.equal(process.argv.length, 2, "Unexpected arguments");
const temp = mkdtempSync(join(tmpdir(), "vera-276-ci-"));
const report = join(temp, "report.json");
try {
  const check = getNamedCheck("research-276");
  const env = {
    ...namedBrowserEnv(check),
    PLAYWRIGHT_JSON_OUTPUT_FILE: report,
  };
  const args = [...namedBrowserArgs(check), "--reporter=line,json"];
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

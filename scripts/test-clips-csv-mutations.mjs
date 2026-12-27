// Run in the managed disposable Linux checkout, under the caller's slot.
// Never modify the retained worktree. Only assertion failures kill mutants.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (
  process.platform !== "linux" ||
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION
)
  throw new Error("CSV mutations require a managed disposable Linux checkout");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" });
const clean = () => {
  if (git("status", "--porcelain")) throw new Error("Dirty mutation checkout");
};
clean();
const file = "packages/catalog/src/index.ts";
const original = readFileSync(file, "utf8");
const suite = "packages/catalog/src/index.test.ts";
const pagination = "#972 exports all 501";
const snapshot =
  "runs every query behind a clip's range and evidence read inside one read-only repeatable-read transaction";
// The CSV method as it was before #972, copied unchanged from
// packages/catalog/src/index.ts at 04181f7243938d5f40e12a558595478bbfbd3e98.
// Kept as a file because CI's checkout has one commit and no older history.
const before972 = readFileSync(
  "scripts/fixtures/clips-csv-before-972.txt",
  "utf8",
);
const start = original.indexOf("  async exportClipCandidatesCsv(");
const end = original.indexOf("  async exportClipCommentsCsv(", start);
if (start < 0 || end <= start) throw new Error("Missing CSV method");
const replace = (before, after) => {
  const method = original.slice(start, end);
  if (method.split(before).length !== 2)
    throw new Error("Missing or ambiguous mutation anchor: " + before);
  return (
    original.slice(0, start) +
    method.replace(before, after) +
    original.slice(end)
  );
};
const scratch = mkdtempSync(join(tmpdir(), "vera-972-mutations-"));
const report = join(scratch, "report.json");

function check(label, source, name, shouldPass, expectedFailure) {
  writeFileSync(file, source);
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      suite,
      "-t",
      name,
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  const json = JSON.parse(readFileSync(report, "utf8"));
  const tests = json.testResults.flatMap((f) => f.assertionResults ?? []);
  const matched = tests.filter((t) => t.fullName.includes(name));
  if (matched.length !== 1)
    throw new Error("Expected exactly one matching regression: " + label);
  const test = matched[0];
  const killed =
    test.status === "failed" &&
    test.failureMessages.some(
      (message) =>
        (/^AssertionError:/.test(message) ||
          /^Error: promise resolved [\s\S]* instead of rejecting/.test(
            message,
          )) &&
        (!expectedFailure || expectedFailure.test(message)),
    );
  if (
    shouldPass
      ? result.status !== 0 || test.status !== "passed"
      : result.status !== 1 || !killed
  )
    throw new Error("Unexpected regression result: " + label);
  console.log((shouldPass ? "PASS: " : "REJECTED: ") + label);
}

try {
  // Same new regression on the exact old production method, not a test that
  // did not exist on main and would otherwise be silently skipped there.
  check(
    "pinned baseline loses row 501",
    original.slice(0, start) + before972 + original.slice(end),
    pagination,
    false,
    /500/,
  );
  check("candidate pagination", original, pagination, true);
  check("candidate transaction", original, snapshot, true);
  for (const [label, before, after, test] of [
    [
      "first-page cap",
      "if (page.rows.length < pageSize) break;",
      "if (page.rows.length <= pageSize) break;",
      pagination,
    ],
    ["tie cursor", "AND c.id > $3::uuid", "AND c.id < $3::uuid", pagination],
    [
      "timestamp precision",
      "cursorCreatedAt = String(last.cursor_created_at);",
      "cursorCreatedAt = iso(last.created_at);",
      pagination,
    ],
    [
      "project isolation",
      "WHERE c.project_id = $1",
      "WHERE ($1::uuid IS NOT NULL)",
      pagination,
    ],
    [
      "read authorization",
      "const project = await this.getProject(actor, projectId);",
      'const project = mapProject((await this.database.query<DbRow>("SELECT * FROM projects WHERE id = $1", [projectId])).rows[0]!);',
      pagination,
    ],
    [
      "snapshot isolation",
      "{ repeatableRead: true },",
      "{ repeatableRead: false },",
      snapshot,
    ],
  ]) {
    check(label, replace(before, after), test, false);
  }
} finally {
  writeFileSync(file, original);
  rmSync(scratch, { recursive: true, force: true });
}
clean();
console.log("All CSV guard mutations rejected and restored");

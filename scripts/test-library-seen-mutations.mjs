// Regression sensitivity checks for #621. Never run in a retained worktree,
// deployed environment, or against a configured PostgreSQL database.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(".");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !root.startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain") ||
  !existsSync("node_modules/vitest/vitest.mjs")
)
  throw new Error("Require a clean managed disposable Linux checkout");

const catalog = "packages/catalog/src/project-library.ts";
const queries = "packages/catalog/src/library-queries.ts";
const suite = "packages/catalog/src/library-queries.test.ts";
const title =
  "tracks a distinct Library visit per member and filters all three item reads";
const start = "async markLibrarySeen(";
const end = "async listItems(";
const cases = [
  [
    "member isolation on update",
    catalog,
    start,
    end,
    "UPDATE library_member_seen SET seen_at=$3 WHERE project_id=$1 AND user_id=$2",
    "UPDATE library_member_seen SET seen_at=$3 WHERE project_id=$1 AND $2::uuid IS NOT NULL",
    suite,
    title,
  ],
  [
    "project isolation on update",
    catalog,
    start,
    end,
    "UPDATE library_member_seen SET seen_at=$3 WHERE project_id=$1 AND user_id=$2",
    "UPDATE library_member_seen SET seen_at=$3 WHERE $1::uuid IS NOT NULL AND user_id=$2",
    suite,
    title,
  ],
  [
    "membership authorization",
    catalog,
    start,
    end,
    "await this.authorizeRead(actor, projectId);",
    "await Promise.resolve();",
    suite,
    title,
  ],
  [
    "own untouched item exclusion",
    queries,
    "",
    "",
    "i.updated_at > $9 AND NOT (i.created_by = $10::uuid AND i.version = 1)",
    "i.updated_at > $9 AND $10::uuid IS NOT NULL",
    suite,
    title,
  ],
  [
    "strict previous visit cutoff",
    queries,
    "",
    "",
    "i.updated_at > $9 AND NOT (i.created_by = $10::uuid AND i.version = 1)",
    "i.updated_at >= $9 AND NOT (i.created_by = $10::uuid AND i.version = 1)",
    suite,
    title,
  ],
];

const temp = mkdtempSync(join(tmpdir(), "vera621-mutations-"));
const report = join(temp, "report.json");
function run(suite, title) {
  rmSync(report, { force: true });
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    suite,
    "-t",
    title,
    "--reporter=json",
    "--outputFile=" + report,
  ];
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    timeout: 180_000,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("VERA621_TEST_PG_"),
      ),
    ),
  });
  if (result.error || result.signal || !existsSync(report))
    throw new Error("Missing terminal regression result: " + title);
  const tests = JSON.parse(readFileSync(report, "utf8"))
    .testResults.flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(title));
  if (tests.length !== 1)
    throw new Error("Expected exactly one test: " + title);
  console.log("EXIT", result.status, "elapsedMs", Date.now() - start, title);
  return { exit: result.status, test: tests[0] };
}
function mutate(original, start, end, before, after) {
  const left = start ? original.indexOf(start) : 0;
  const right = end
    ? original.indexOf(end, left + start.length)
    : original.length;
  if (left < 0 || right < 0) throw new Error("Missing mutation scope");
  const section = original.slice(left, right);
  if (section.split(before).length !== 2)
    throw new Error("Mutation anchor is missing or ambiguous: " + before);
  return (
    original.slice(0, left) +
    section.replace(before, after) +
    original.slice(right)
  );
}
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  const suites = new Map(cases.map((entry) => [entry[7], entry[6]]));
  for (const [title, suite] of suites) {
    const result = run(suite, title);
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Baseline did not pass: " + title);
  }
  for (const [name, file, start, end, before, after, suite, title] of cases) {
    const original = readFileSync(file, "utf8");
    try {
      let candidate = mutate(original, start, end, before, after);
      if (name === "membership authorization")
        candidate = mutate(
          candidate,
          start,
          end,
          'requirePermission(member.rows[0]?.role, "read");',
          "void member;",
        );
      writeFileSync(file, candidate);
      const result = run(suite, title);
      if (
        result.exit !== 1 ||
        result.test.status !== "failed" ||
        !result.test.failureMessages.some((message) =>
          /^(AssertionError:|Error: expected [\s\S]*to (match|equal|be)|Error: promise resolved[\s\S]*instead of rejecting|Error: promise rejected[\s\S]*instead of resolving)/.test(
            message,
          ),
        )
      )
        throw new Error("No expected assertion rejected mutation: " + name);
      console.log("REJECTED", name, result.test.failureMessages[0]);
    } finally {
      writeFileSync(file, original);
    }
  }
  for (const [title, suite] of suites) {
    const result = run(suite, title);
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Restored baseline did not pass: " + title);
  }
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout was not restored");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// Regression sensitivity checks for #411. Never run in a retained worktree,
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

const catalog = "packages/catalog/src/index.ts";
const catalogTests = "packages/catalog/src/index.test.ts";
const finalized =
  "atomically activates the version, completes the claimed job, and readies linked items";
const cases = [
  [
    "terminal item guard",
    catalog,
    "async cancelTranscriptionBatchItem(",
    "async retryTranscriptionBatchItem(",
    'state !== "canceling" && !isTranscriptionItemCancelable(state)',
    "false",
    catalogTests,
    finalized,
  ],
  [
    "bulk terminal preservation predicate",
    catalog,
    "async controlTranscriptionBatch(",
    "",
    "WHERE batch_id = $2 AND state = ANY($3::text[])",
    "WHERE batch_id = $2 AND $3::text[] IS NOT NULL AND state NOT IN ('canceling', 'canceled')",
    catalogTests,
    finalized,
  ],
];

const temp = mkdtempSync(join(tmpdir(), "vera411-mutations-"));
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
        ([key]) => !key.startsWith("VERA50_TEST_PG_"),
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
      writeFileSync(file, mutate(original, start, end, before, after));
      const result = run(suite, title);
      if (
        result.exit !== 1 ||
        result.test.status !== "failed" ||
        !result.test.failureMessages.some((message) =>
          name === "terminal item guard"
            ? /promise resolved[\s\S]*instead of rejecting/i.test(message)
            : /bulk cancellation must preserve ready and failed counts/i.test(
                message,
              ),
        )
      ) {
        console.error("Unexpected mutation result", name, result.test);
        throw new Error("No expected assertion rejected mutation: " + name);
      }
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

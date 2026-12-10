// Fixture-only guard regression acceptance in Conductor's disposable checkout.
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
  throw new Error("Mutation tests require a managed disposable Linux checkout");
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw new Error("Mutation tests require a clean checkout");

const catalog = "packages/catalog/src/project-library.ts";
const runner = "apps/local-agent/src/local-video-dimensions-backfill.ts";
const catalogTests = "apps/cloud-api/src/local-video-dimensions.test.ts";
const runnerTests =
  "apps/local-agent/src/local-video-dimensions-backfill.test.ts";
const noOp = "corrects only geometry and version";
const rejected = "rejects wrong identity, wrong scope";
const cases = [
  [catalog, "details.width === input.width &&", "false &&", catalogTests, noOp],
  [
    catalog,
    "current.version !== input.expectedVersion",
    "false",
    catalogTests,
    noOp,
  ],
  [
    catalog,
    "version=$3\n           AND kind='local_video'",
    "version >= $3\n           AND kind='local_video'",
    catalogTests,
    "rejects a version change between the read and conditional update",
  ],
  [
    catalog,
    "!sameLocalFile(localFile, input.identity) ||",
    "false ||",
    catalogTests,
    rejected,
  ],
  [
    catalog,
    'role !== "owner" && role !== "administrator"',
    "false",
    catalogTests,
    rejected,
  ],
  [
    runner,
    "details.width === width &&",
    "false &&",
    runnerTests,
    "writes only differing geometry",
  ],
  [
    runner,
    "options.apply !== true",
    "false",
    runnerTests,
    "collects all pages",
  ],
  [
    runner,
    "await original.check();",
    "/* fixture mutation: final check omitted */",
    runnerTests,
    "closes on a changed original",
  ],
  [
    runner,
    "source.projectId !== projectId || id <= lastId",
    "id <= lastId",
    runnerTests,
    "refuses foreign list",
  ],
];
const root = mkdtempSync(join(tmpdir(), "vera246-mutations-"));
const run = (files, report) =>
  spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      ...files,
      ...(report ? ["--reporter=json", "--outputFile=" + report] : []),
    ],
    { stdio: "inherit" },
  );
try {
  // Establish green before interpreting any negative result.
  const baseline = run([catalogTests, runnerTests]);
  if (baseline.error || baseline.status !== 0)
    throw new Error("Unmodified fixture suites did not pass");
  for (const [path, before, after, suite, name] of cases) {
    const original = readFileSync(path, "utf8");
    const start =
      path === catalog
        ? original.indexOf("  async repairLocalVideoDisplayDimensions(")
        : 0;
    const end =
      path === catalog
        ? original.indexOf("  async createTranscriptClip(", start)
        : original.length;
    const section = original.slice(start, end);
    if (start < 0 || end < 0 || section.split(before).length !== 2)
      throw new Error("Unexpected fixture mutation anchor: " + name);
    const report = join(root, "report.json");
    try {
      writeFileSync(
        path,
        original.slice(0, start) +
          section.replace(before, after) +
          original.slice(end),
      );
      const result = run([suite], report);
      if (result.error) throw result.error;
      const json = JSON.parse(readFileSync(report, "utf8"));
      const assertions = json.testResults.flatMap(
        (file) => file.assertionResults ?? [],
      );
      const caught = assertions.some(
        (test) =>
          test.status === "failed" &&
          test.fullName.includes(name) &&
          test.failureMessages.some(
            (message) =>
              /^AssertionError:/.test(message) ||
              /^Error: promise resolved [\s\S]* instead of rejecting/.test(
                message,
              ),
          ),
      );
      if (result.status !== 1 || !caught)
        throw new Error(
          "Expected regression assertion did not reject mutation: " + name,
        );
      console.log("REJECTED:", path, name);
    } finally {
      writeFileSync(path, original);
      rmSync(report, { force: true });
    }
  }
  if (status()) throw new Error("Mutation restoration left a dirty checkout");
  const restored = run([catalogTests, runnerTests]);
  if (restored.error || restored.status !== 0 || status())
    throw new Error("Restored fixtures failed or checkout is dirty");
  console.log("All guard mutations rejected; restored fixtures passed");
} finally {
  rmSync(root, { recursive: true, force: true });
}

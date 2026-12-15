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
import { join, resolve } from "node:path";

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
const staleReplay =
  "rejects a repeated stale expected version before identical geometry no-op";
const rejected = "rejects wrong identity, wrong scope";
const cases = [
  [catalog, "details.width === input.width &&", "false &&", catalogTests, noOp],
  [
    catalog,
    "current.version !== input.expectedVersion",
    "false",
    catalogTests,
    staleReplay,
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
  for (const [index, [path, before, after, suite, name]] of cases.entries()) {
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
    // Each child gets a fresh report; never classify a previous child's JSON.
    const report = join(root, "report-" + index + ".json");
    try {
      writeFileSync(
        path,
        original.slice(0, start) +
          section.replace(before, after) +
          original.slice(end),
      );
      const result = run([suite], report);
      let files = [];
      let assertions = [];
      try {
        if (result.error) throw result.error;
        if (result.signal)
          throw new Error("Mutation child terminated by " + result.signal);
        let json;
        try {
          json = JSON.parse(readFileSync(report, "utf8"));
        } catch (error) {
          throw new Error("Missing or invalid fixture mutation report", {
            cause: error,
          });
        }
        if (!Array.isArray(json?.testResults))
          throw new Error("Invalid fixture mutation report: no testResults");
        files = json.testResults;
        const matching = files.filter(
          (file) =>
            typeof file?.name === "string" &&
            resolve(file.name) === resolve(suite),
        );
        if (
          matching.length !== 1 ||
          !Array.isArray(matching[0].assertionResults)
        )
          throw new Error("Missing or invalid target suite in fixture report");
        assertions = matching[0].assertionResults;
        if (
          assertions.some(
            (test) =>
              typeof test?.fullName !== "string" ||
              typeof test.status !== "string" ||
              !Array.isArray(test.failureMessages) ||
              test.failureMessages.some(
                (message) => typeof message !== "string",
              ),
          )
        )
          throw new Error("Invalid fixture assertion results");
        const caught = assertions.some(
          (test) =>
            test.status === "failed" &&
            (name === staleReplay
              ? test.fullName ===
                "registered video display dimension repair " + staleReplay
              : test.fullName.includes(name)) &&
            test.failureMessages.some((message) =>
              name === staleReplay
                ? /^AssertionError:/.test(message) &&
                  /expected 200 to be 409\b/.test(message.split("\n")[0])
                : /^AssertionError:/.test(message) ||
                  /^Error: promise resolved [\s\S]* instead of rejecting/.test(
                    message,
                  ),
            ),
        );
        if (result.status !== 1 || !caught)
          throw new Error(
            "Expected regression assertion did not reject mutation: " + name,
          );
      } catch (error) {
        // The reports contain synthetic fixtures only. Preserve bounded
        // diagnostics in the terminal log before finally removes the JSON.
        console.error(
          "Unexpected fixture mutation result:",
          JSON.stringify({
            case: index + 1,
            path,
            suite,
            name,
            status: result.status,
            signal: result.signal,
            error: String(error).slice(0, 1000),
            cause: error.cause && String(error.cause).slice(0, 1000),
            files: files.slice(0, 10).map((file) => file?.name),
            assertions: assertions
              .filter(
                (test) =>
                  test?.status === "failed" ||
                  (typeof test?.fullName === "string" &&
                    test.fullName.includes(name)),
              )
              .slice(0, 10)
              .map((test) => ({
                fullName: test.fullName,
                status: test.status,
                failureMessages: Array.isArray(test.failureMessages)
                  ? test.failureMessages
                      .slice(0, 2)
                      .map((message) => String(message).slice(0, 3000))
                  : [],
              })),
          }),
        );
        throw error;
      }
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

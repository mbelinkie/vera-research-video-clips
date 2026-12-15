import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const zones = ["UTC", "America/New_York", "Pacific/Chatham"];

function readReport(path) {
  const report = JSON.parse(readFileSync(path, "utf8"));
  const counts = [
    "numTotalTests",
    "numPassedTests",
    "numFailedTests",
    "numPendingTests",
    "numTodoTests",
    "numFailedTestSuites",
  ];
  if (
    !report ||
    typeof report.success !== "boolean" ||
    counts.some(
      (key) => !Number.isSafeInteger(report[key]) || report[key] < 0,
    ) ||
    !Array.isArray(report.testResults) ||
    report.testResults.length === 0
  ) {
    throw new Error("invalid or empty Vitest JSON report");
  }
  const failures = [];
  let failedAssertions = 0;
  let passedAssertions = 0;
  let totalAssertions = 0;
  for (const suite of report.testResults) {
    if (
      typeof suite?.name !== "string" ||
      !["passed", "failed"].includes(suite.status) ||
      !Array.isArray(suite.assertionResults)
    ) {
      throw new Error("invalid Vitest suite result");
    }
    let failed = false;
    for (const assertion of suite.assertionResults) {
      if (
        typeof assertion?.fullName !== "string" ||
        !["passed", "failed", "pending", "skipped", "todo"].includes(
          assertion.status,
        )
      ) {
        throw new Error("invalid Vitest assertion result");
      }
      totalAssertions++;
      if (assertion.status === "passed") passedAssertions++;
      if (assertion.status === "failed") {
        failed = true;
        failedAssertions++;
        failures.push(`${suite.name}: ${assertion.fullName}`);
      }
    }
    if (!failed && suite.status === "failed") {
      failures.push(`${suite.name}: suite/load failure (no failing test name)`);
    }
  }
  if (
    failedAssertions !== report.numFailedTests ||
    passedAssertions !== report.numPassedTests ||
    totalAssertions !== report.numTotalTests
  ) {
    throw new Error("inconsistent Vitest test counts");
  }
  return { report, failures };
}

export function runTimezones({
  spawn = spawnSync,
  env = process.env,
  log = console.log,
  cwd = root,
  executable = process.execPath,
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), "vera-timezones-"));
  const results = [];
  try {
    for (const [index, zone] of zones.entries()) {
      const path = join(directory, `zone-${index}.json`);
      const start = Date.now();
      const result = { zone, failures: [], problems: [] };
      log(`\n=== TZ=${zone} ===`);
      try {
        const child = spawn(
          executable,
          [
            join(cwd, "node_modules", "vitest", "vitest.mjs"),
            "run",
            "--maxWorkers=1",
            "--exclude",
            "tests/e2e/**",
            "--reporter=default",
            "--reporter=json",
            `--outputFile.json=${path}`,
          ],
          { cwd, env: { ...env, TZ: zone }, stdio: "inherit" },
        );
        if (child.error) result.problems.push(child.error.message);
        if (child.signal) result.problems.push(`signal ${child.signal}`);
        if (child.status !== 0)
          result.problems.push(`exit status ${child.status}`);
      } catch (error) {
        result.problems.push(`spawn failed: ${error.message}`);
      }
      try {
        const { report, failures } = readReport(path);
        result.report = report;
        result.failures = failures;
        if (report.numTotalTests === 0)
          result.problems.push("empty Vitest test set");
        if (
          !report.success ||
          report.numFailedTests ||
          report.numFailedTestSuites ||
          failures.length
        ) {
          result.problems.push("Vitest reported failure");
        }
      } catch (error) {
        result.problems.push(`report unavailable: ${error.message}`);
      }
      result.elapsed = ((Date.now() - start) / 1000).toFixed(1);
      results.push(result);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }

  log("\nTime zone | Result | Passed | Failed | Skipped | Seconds");
  for (const { zone, report, problems, elapsed } of results) {
    log(
      [
        zone,
        problems.length ? "FAIL" : "PASS",
        report?.numPassedTests ?? "?",
        report?.numFailedTests ?? "?",
        report ? report.numPendingTests + report.numTodoTests : "?",
        elapsed,
      ].join(" | "),
    );
  }
  for (const { zone, failures, problems } of results) {
    for (const detail of [...problems, ...failures]) log(`[${zone}] ${detail}`);
  }
  return results.some((result) => result.problems.length) ? 1 : 0;
}

if (
  process.argv[1] &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  process.exitCode = runTimezones();
}

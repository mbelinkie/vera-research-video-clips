import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
// America/New_York is covered on every PR by the Core checks job in test.yml.
const zones = ["UTC", "Pacific/Chatham"];

// Temporary, Producer-authorized exception. Remove when #276 fixes the fixtures.
const followUp =
  "https://github.com/mbelinkie/vera-research-video-clips/issues/447#issuecomment-7739962408";
const libraryFile = "apps/web/src/lifted/library-row-values.test.ts";
const knownFailures = [
  {
    zone: "Pacific/Chatham",
    file: libraryFile,
    name: "Library row values fills the design's Q-0011 book quote row from a real item",
    object: true,
    before: '"meta": "you · 13 Nov"',
    after: '"meta": "you · 14 Nov"',
    link: followUp,
  },
  {
    zone: "Pacific/Chatham",
    file: libraryFile,
    name: "Library row values leaves the logger out until the member list names them",
    before: "13 Nov",
    after: "14 Nov",
    link: followUp,
  },
];

// Vitest's JSON reporter does not include unhandled errors or nested hook errors.
// Match the actual assertion difference too, not just the file or test name.
export function knownAssertion(zone, file, name, errors) {
  const entry = knownFailures.find(
    (e) => e.zone === zone && e.file === file && e.name === name,
  );
  if (!entry || errors.length !== 1) return false;
  const { name: errorName, expected, actual } = errors[0];
  return (
    errorName === "AssertionError" &&
    typeof expected === "string" &&
    typeof actual === "string" &&
    (entry.object
      ? expected.startsWith("{\n") && expected.includes(entry.before)
      : expected === entry.before) &&
    expected.replace(entry.before, entry.after) === actual
  );
}

function readReceiptJson(path, role) {
  let raw;
  try {
    raw = readFileSync(path, "utf8");
  } catch {
    throw new Error(`${role}: could not read file`);
  }
  try {
    return JSON.parse(raw);
  } catch {
    // Native parser errors can contain fragments of the receipt.
    throw new Error(`${role}: invalid JSON`);
  }
}

function readGuard(path, report) {
  const guard = readReceiptJson(path, "supplemental guard receipt");
  if (
    !guard ||
    !["passed", "failed", "interrupted"].includes(guard.reason) ||
    !Number.isSafeInteger(guard.unhandled) ||
    guard.unhandled < 0 ||
    !Number.isSafeInteger(guard.suiteErrors) ||
    guard.suiteErrors < 0 ||
    guard.modules !== report.testResults.length ||
    !Array.isArray(guard.known) ||
    guard.known.some(
      (entry) =>
        typeof entry?.file !== "string" || typeof entry?.name !== "string",
    )
  ) {
    throw new Error("invalid Vitest guard receipt");
  }
  return guard;
}

function readReport(path, cwd) {
  const report = readReceiptJson(path, "main report");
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
        failures.push({
          file: relative(cwd, suite.name),
          name: assertion.fullName,
          detail: `${suite.name}: ${assertion.fullName}`,
        });
      }
    }
    if (failed && suite.status !== "failed") {
      throw new Error("inconsistent Vitest suite status");
    }
    if (!failed && suite.status === "failed") {
      failures.push({
        detail: `${suite.name}: suite/load failure (no failing test name)`,
      });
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
      const result = { zone, failures: [], known: [], problems: [] };
      let child;
      log(`\n=== TZ=${zone} ===`);
      try {
        child = spawn(
          executable,
          [
            join(cwd, "node_modules", "vitest", "vitest.mjs"),
            "run",
            "--maxWorkers=1",
            "--exclude",
            "tests/e2e/**",
            "--reporter=default",
            "--reporter=json",
            `--reporter=${join(cwd, "scripts", "timezone-guard-reporter.mjs")}`,
            `--outputFile.json=${path}`,
          ],
          {
            cwd,
            env: {
              ...env,
              TZ: zone,
              VERA_TIMEZONE_GUARD_REPORT: `${path}.guard.json`,
            },
            stdio: "inherit",
          },
        );
        if (child.error) result.problems.push(child.error.message);
        if (child.signal) result.problems.push(`signal ${child.signal}`);
      } catch (error) {
        result.problems.push(`spawn failed: ${error.message}`);
      }
      try {
        const { report, failures } = readReport(path, cwd);
        result.report = report;
        result.failures = failures.map((failure) => failure.detail);
        const guard = readGuard(`${path}.guard.json`, report);
        if (
          guard.unhandled ||
          guard.suiteErrors ||
          guard.reason === "interrupted"
        )
          result.problems.push(
            "Vitest unhandled, suite, or interrupted run error",
          );
        if (report.numTotalTests === 0)
          result.problems.push("empty Vitest test set");
        const matches = failures.map((failure) =>
          knownFailures.find(
            (entry) =>
              entry.zone === zone &&
              entry.file === failure.file &&
              entry.name === failure.name &&
              guard.known.some(
                (known) =>
                  known.file === entry.file && known.name === entry.name,
              ),
          ),
        );
        const onlyKnown =
          failures.length > 0 &&
          matches.every(Boolean) &&
          new Set(matches).size === matches.length &&
          guard.known.length === matches.length &&
          report.numFailedTests === failures.length &&
          report.numFailedTestSuites > 0 &&
          report.success === false &&
          guard.reason === "failed" &&
          !report.snapshot?.failure &&
          child?.status === 1 &&
          result.problems.length === 0;
        result.known = [...new Set(matches.filter(Boolean))];
        if (onlyKnown) {
          result.failures = [];
        } else {
          if (child?.status !== 0)
            result.problems.push(`exit status ${child?.status}`);
          if (
            !report.success ||
            report.numFailedTests ||
            report.numFailedTestSuites ||
            failures.length ||
            guard.reason !== "passed" ||
            guard.known.length
          )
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
  for (const { zone, report, problems, elapsed, known } of results) {
    log(
      [
        zone,
        problems.length ? "FAIL" : known.length ? "KNOWN" : "PASS",
        report?.numPassedTests ?? "?",
        report?.numFailedTests ?? "?",
        report ? report.numPendingTests + report.numTodoTests : "?",
        elapsed,
      ].join(" | "),
    );
  }
  for (const { zone, failures, problems, known } of results) {
    for (const entry of known)
      log(`[${zone}] KNOWN ${entry.file}: ${entry.name} (${entry.link})`);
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

import assert from "node:assert/strict";
import { writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { runTimezones } from "./test-timezones.mjs";

const zoneNames = ["UTC", "America/New_York", "Pacific/Chatham"];

function report({ failed = false, suiteFailed = false } = {}) {
  return {
    success: !failed && !suiteFailed,
    numTotalTests: 1,
    numPassedTests: failed ? 0 : 1,
    numFailedTests: failed ? 1 : 0,
    numPendingTests: 0,
    numTodoTests: 0,
    numFailedTestSuites: failed || suiteFailed ? 1 : 0,
    testResults: [
      {
        name: "/repo/date.test.ts",
        status: failed || suiteFailed ? "failed" : "passed",
        assertionResults: [
          {
            fullName: "date shows viewer day",
            status: failed ? "failed" : "passed",
          },
        ],
      },
    ],
  };
}

function run(behavior = () => ({ report: report(), status: 0 })) {
  const calls = [];
  const lines = [];
  const env = { TZ: "Asia/Tokyo", CI: "true", EXAMPLE: "value" };
  const status = runTimezones({
    executable: "/node",
    cwd: "/repo",
    env,
    log: (line) => lines.push(line),
    spawn: (command, args, options) => {
      const path = args.at(-1).slice("--outputFile.json=".length);
      calls.push({ command, args, options, path });
      const outcome = behavior(options.env.TZ);
      if (outcome.report !== undefined) {
        writeFileSync(path, JSON.stringify(outcome.report));
      }
      if (outcome.raw !== undefined) writeFileSync(path, outcome.raw);
      if (outcome.throw) throw new Error(outcome.throw);
      return {
        status: outcome.status,
        signal: outcome.signal,
        error: outcome.error,
      };
    },
  });
  assert.deepEqual(
    calls.map((call) => call.options.env.TZ),
    zoneNames,
  );
  assert.equal(env.TZ, "Asia/Tokyo");
  assert.equal(new Set(calls.map((call) => call.path)).size, 3);
  for (const [index, call] of calls.entries()) {
    assert.equal(call.command, "/node");
    assert.deepEqual(call.args, [
      join("/repo", "node_modules", "vitest", "vitest.mjs"),
      "run",
      "--maxWorkers=1",
      "--exclude",
      "tests/e2e/**",
      "--reporter=default",
      "--reporter=json",
      `--outputFile.json=${call.path}`,
    ]);
    assert.deepEqual(call.options, {
      cwd: "/repo",
      env: { ...env, TZ: zoneNames[index] },
      stdio: "inherit",
    });
    assert.equal(existsSync(call.path), false);
  }
  return { status, output: lines.join("\n") };
}

test("runs the exact Vitest selection once in each zone and summarizes passes", () => {
  const { status, output } = run();
  assert.equal(status, 0);
  for (const zone of zoneNames)
    assert.ok(output.includes(`${zone} | PASS | 1 | 0 | 0`));
});

test("reports failing names and suite-only failures while attempting all zones", () => {
  const { status, output } = run((zone) =>
    zone === "UTC"
      ? { report: report({ failed: true }), status: 1 }
      : zone === "America/New_York"
        ? { report: report({ suiteFailed: true }), status: 1 }
        : { report: report(), status: 0 },
  );
  assert.equal(status, 1);
  assert.match(output, /UTC \| FAIL \| 0 \| 1/);
  assert.match(output, /\[UTC\] \/repo\/date.test.ts: date shows viewer day/);
  assert.match(output, /\[America\/New_York\].*suite\/load failure/);
  assert.match(output, /Pacific\/Chatham \| PASS/);
});

test("fails closed even if a failed report exits zero", () => {
  const { status, output } = run(() => ({
    report: report({ failed: true }),
    status: 0,
  }));
  assert.equal(status, 1);
  assert.match(output, /Vitest reported failure/);
});

test("fails closed on missing, malformed, empty and inconsistent reports", () => {
  for (const outcome of [
    { status: 0 },
    { status: 0, raw: "{" },
    { status: 0, report: {} },
    { status: 0, report: { ...report(), numTotalTests: 0 } },
    { status: 0, report: { ...report(), numFailedTests: 1 } },
    { status: 0, report: { ...report(), numPassedTests: 0 } },
    { status: 0, report: { ...report(), numTotalTests: 2 } },
  ]) {
    const { status, output } = run(() => outcome);
    assert.equal(status, 1);
    assert.match(output, /report unavailable/);
  }
});

test("nonzero exits, signals and spawn errors cannot be masked by passing reports", () => {
  for (const outcome of [
    { status: 2 },
    { status: null, signal: "SIGTERM" },
    { status: null, error: new Error("ENOENT") },
    { throw: "spawn exception" },
  ]) {
    const { status, output } = run(() => ({ report: report(), ...outcome }));
    assert.equal(status, 1);
    assert.match(output, /Pacific\/Chatham \| FAIL/);
  }
});

test("names a load failure even if no tests could be collected", () => {
  const empty = {
    ...report({ suiteFailed: true }),
    numTotalTests: 0,
    numPassedTests: 0,
    testResults: [
      { name: "/repo/broken.test.ts", status: "failed", assertionResults: [] },
    ],
  };
  const { status, output } = run(() => ({ report: empty, status: 1 }));
  assert.equal(status, 1);
  assert.match(output, /empty Vitest test set/);
  assert.match(output, /broken.test.ts: suite\/load failure/);
});

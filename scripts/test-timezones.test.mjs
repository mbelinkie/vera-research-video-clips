import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { knownAssertion, runTimezones } from "./test-timezones.mjs";

const zoneNames = ["UTC", "Pacific/Chatham"];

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
      if (outcome.guard !== null && outcome.report) {
        writeFileSync(
          `${path}.guard.json`,
          JSON.stringify(
            outcome.guard ?? {
              reason: outcome.report.success ? "passed" : "failed",
              unhandled: 0,
              suiteErrors: 0,
              modules: outcome.report.testResults?.length,
              known: [],
            },
          ),
        );
      }
      if (outcome.raw !== undefined) writeFileSync(path, outcome.raw);
      if (outcome.guardRaw !== undefined)
        writeFileSync(`${path}.guard.json`, outcome.guardRaw);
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
  assert.equal(new Set(calls.map((call) => call.path)).size, zoneNames.length);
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
      "--reporter=/repo/scripts/timezone-guard-reporter.mjs",
      `--outputFile.json=${call.path}`,
    ]);
    assert.deepEqual(call.options, {
      cwd: "/repo",
      env: {
        ...env,
        TZ: zoneNames[index],
        VERA_TIMEZONE_GUARD_REPORT: `${call.path}.guard.json`,
      },
      stdio: "inherit",
    });
    assert.equal(existsSync(call.path), false);
    assert.equal(existsSync(`${call.path}.guard.json`), false);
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
      : { report: report({ suiteFailed: true }), status: 1 },
  );
  assert.equal(status, 1);
  assert.match(output, /UTC \| FAIL \| 0 \| 1/);
  assert.match(output, /\[UTC\] \/repo\/date.test.ts: date shows viewer day/);
  assert.match(output, /\[Pacific\/Chatham\].*suite\/load failure/);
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

for (const { role, zone, overrides, counts, reason, marker } of [
  {
    role: "main report",
    zone: "UTC",
    overrides: {
      raw: "PRIVATE_MAIN_PAYLOAD",
      guardRaw: "PRIVATE_UNUSED_GUARD",
    },
    counts: "? | ? | ?",
    reason: "invalid JSON",
    marker: "PRIVATE_",
  },
  {
    role: "supplemental guard receipt",
    zone: "Pacific/Chatham",
    overrides: { guardRaw: "PRIVATE_GUARD_PAYLOAD" },
    counts: "1 | 0 | 0",
    reason: "invalid JSON",
    marker: "PRIVATE_",
  },
  {
    role: "supplemental guard receipt",
    zone: "UTC",
    overrides: { guardRaw: "" },
    counts: "1 | 0 | 0",
    reason: "invalid JSON",
  },
  {
    role: "main report",
    zone: "UTC",
    overrides: { report: undefined },
    counts: "? | ? | ?",
    reason: "could not read file",
  },
  {
    role: "supplemental guard receipt",
    zone: "UTC",
    overrides: { guard: null },
    counts: "1 | 0 | 0",
    reason: "could not read file",
  },
]) {
  test(`${zone}: ${role} ${reason}${overrides.guardRaw === "" ? " (empty receipt)" : ""}`, () => {
    const { status, output } = run((current) => ({
      report: report(),
      status: 0,
      ...(current === zone ? overrides : {}),
    }));
    assert.equal(status, 1);
    assert.ok(output.includes(`${zone} | FAIL | ${counts}`));
    for (const other of zoneNames.filter((name) => name !== zone))
      assert.ok(output.includes(`${other} | PASS | 1 | 0 | 0`));
    assert.deepEqual(
      output.split("\n").filter((line) => line.startsWith(`[${zone}]`)),
      [`[${zone}] report unavailable: ${role}: ${reason}`],
    );
    if (marker) assert.ok(!output.includes(marker));
  });
}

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

const file = "apps/web/src/lifted/library-row-values.test.ts";
const knownNames = [
  "Library row values fills the design's Q-0011 book quote row from a real item",
  "Library row values leaves the logger out until the member list names them",
];
function protectedOutcome() {
  const r = report({ failed: true });
  r.numTotalTests = r.numFailedTests = 2;
  r.testResults[0].name = `/repo/${file}`;
  r.testResults[0].assertionResults = knownNames.map((fullName) => ({
    fullName,
    status: "failed",
  }));
  return {
    report: r,
    status: 1,
    guard: {
      reason: "failed",
      unhandled: 0,
      suiteErrors: 0,
      modules: 1,
      known: knownNames.map((name) => ({ file, name })),
    },
  };
}

test("only the two authorized Chatham assertions are reported as KNOWN", () => {
  const { status, output } = run((zone) =>
    zone === "Pacific/Chatham"
      ? protectedOutcome()
      : { report: report(), status: 0 },
  );
  assert.equal(status, 0);
  assert.match(output, /Pacific\/Chatham \| KNOWN \| 0 \| 2/);
  for (const name of knownNames) assert.ok(output.includes(`${file}: ${name}`));
  assert.match(output, /issues\/447#issuecomment-7739962408/);
  assert.equal(run(() => protectedOutcome()).status, 1, "other zones fail");
});

test("a malformed supplemental receipt cannot authorize a recognized failure", () => {
  const { status, output } = run((zone) =>
    zone === "Pacific/Chatham"
      ? { ...protectedOutcome(), guardRaw: "PRIVATE_GUARD_PAYLOAD" }
      : { report: report(), status: 0 },
  );
  assert.equal(status, 1);
  assert.match(output, /Pacific\/Chatham \| FAIL \| 0 \| 2/);
  assert.ok(
    output
      .split("\n")
      .includes(
        "[Pacific/Chatham] report unavailable: supplemental guard receipt: invalid JSON",
      ),
  );
  assert.ok(!output.includes("KNOWN"));
  assert.ok(!output.includes("PRIVATE_"));
});

test("unknown failures and run-level errors cannot ride on a known assertion", () => {
  for (const modify of [
    (o) => {
      o.report.testResults[0].assertionResults[0].fullName =
        "unknown failure in protected file";
    },
    (o) => {
      o.report.testResults[0].name = `/elsewhere/${file}`;
    },
    (o) => {
      o.guard.known.pop();
    },
    (o) => {
      o.guard.unhandled = 1;
    },
    (o) => {
      o.guard.suiteErrors = 1;
    },
    (o) => {
      o.guard.reason = "interrupted";
    },
    (o) => {
      o.guard = null;
    },
    (o) => {
      o.status = 2;
    },
    (o) => {
      o.status = 0;
    },
    (o) => {
      o.signal = "SIGTERM";
    },
    (o) => {
      o.report.snapshot = { failure: true };
    },
    (o) => {
      o.report.testResults.push({
        name: "/repo/broken.test.ts",
        status: "failed",
        assertionResults: [],
      });
      o.guard.modules++;
    },
  ]) {
    const { status, output } = run((zone) => {
      if (zone !== "Pacific/Chatham") return { report: report(), status: 0 };
      const o = protectedOutcome();
      modify(o);
      return o;
    });
    assert.equal(status, 1);
    assert.match(output, /Pacific\/Chatham \| FAIL/);
  }
});

test("matches exact assertion difference, not another error in the same test", () => {
  const dateError = {
    name: "AssertionError",
    expected: "13 Nov",
    actual: "14 Nov",
  };
  const rowError = {
    name: "AssertionError",
    expected: '{\n  "meta": "you · 13 Nov", "other": 1 }',
    actual: '{\n  "meta": "you · 14 Nov", "other": 1 }',
  };
  for (const [i, error] of [rowError, dateError].entries()) {
    assert.equal(
      knownAssertion("Pacific/Chatham", file, knownNames[i], [error]),
      true,
    );
    assert.equal(knownAssertion("UTC", file, knownNames[i], [error]), false);
    assert.equal(
      knownAssertion("Pacific/Chatham", file, knownNames[i], [
        { ...error, actual: "wrong" },
      ]),
      false,
    );
    assert.equal(
      knownAssertion("Pacific/Chatham", file, knownNames[i], [error, error]),
      false,
    );
    assert.equal(
      knownAssertion("Pacific/Chatham", file, knownNames[i], [
        { ...error, name: "TypeError" },
      ]),
      false,
    );
  }
});

test("pull requests run in New York time; the other zones run nightly", () => {
  const workflow = (name) =>
    readFileSync(
      new URL(`../.github/workflows/${name}`, import.meta.url),
      "utf8",
    );
  assert.match(
    workflow("test.yml"),
    / {8}env:\n {10}TZ: America\/New_York\n {8}run: npm run check\n/,
  );
  const nightly = workflow("timezones.yml");
  assert.match(nightly, /^ {2}schedule:\n {4}- cron: /m);
  assert.match(nightly, /run: npm run test:timezones/);
  assert.doesNotMatch(nightly, /pull_request/);
});

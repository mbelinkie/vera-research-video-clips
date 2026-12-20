import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { requireNativeAssertions } from "./native-postgres-verifier.mjs";
import { discover, selectVerifiers } from "./run-verifiers.mjs";
import {
  requireSourceDedupBrowserReport,
  sourceDedupBrowserTitle,
} from "./check-source-dedup-browser-report.mjs";

const file = "packages/catalog/src/source-dedup.postgres.integration.test.ts";
const title =
  "native PG source identity is project-scoped across independent writers (#275 foundation)";
test("native source dedup is registered and requires the exact passing assertion", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url)),
  );
  assert.equal(
    scripts["test:source-dedup:postgres"],
    "node scripts/test-source-dedup-postgres.mjs",
  );
  assert.ok(
    discover(scripts).some(
      ({ name, group }) =>
        name === "test:source-dedup:postgres" && group === "postgres",
    ),
  );
  const report = {
    success: true,
    testResults: [
      { name: resolve(file), assertionResults: [{ title, status: "passed" }] },
    ],
  };
  requireNativeAssertions(report, [{ file, title }]);
  for (const mutate of [
    (r) => {
      r.success = false;
    },
    (r) => {
      r.testResults = [];
    },
    (r) => {
      r.testResults[0].name = resolve("wrong.test.ts");
    },
    (r) => {
      r.testResults[0].assertionResults[0].title = "wrong title";
    },
    (r) => {
      r.testResults[0].assertionResults[0].status = "skipped";
    },
    (r) => {
      r.testResults[0].assertionResults.push(
        r.testResults[0].assertionResults[0],
      );
    },
  ]) {
    const bad = structuredClone(report);
    mutate(bad);
    assert.throws(() => requireNativeAssertions(bad, [{ file, title }]));
  }
});

test("source dedup mutation verifier is registered and selectable only in the mutation group", () => {
  const { scripts } = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url)),
  );
  const name = "test:source-dedup:mutations";
  const registration = { name, group: "mutations" };
  assert.equal(scripts[name], "node scripts/verify-source-dedup-mutations.mjs");
  assert.equal(Object.hasOwn(scripts, "verify:source-dedup-mutations"), false);
  assert.deepEqual(
    discover(scripts).filter((row) => row.name === name),
    [registration],
  );
  assert.deepEqual(
    selectVerifiers(scripts, ["--group", "mutations"]).filter(
      (row) => row.name === name,
    ),
    [registration],
  );
  assert.ok(
    !selectVerifiers(scripts, ["--group", "postgres"]).some(
      (row) => row.name === name,
    ),
  );
  assert.deepEqual(selectVerifiers(scripts, ["--only", name]), [registration]);
});

function passingReceipt() {
  return {
    stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0 },
    errors: [],
    suites: [
      {
        suites: [
          {
            specs: [
              {
                title:
                  "Research #275 simultaneous contributor adds and source navigation",
                file: "browser-auth.spec.ts",
                tests: [
                  {
                    projectName: "chromium-auth",
                    expectedStatus: "passed",
                    status: "expected",
                    results: [{ status: "passed" }],
                  },
                ],
              },
            ],
          },
        ],
      },
    ],
  };
}

test("browser result guard rejects empty, skipped, wrong or flaky named results", () => {
  const report = passingReceipt();
  assert.equal(
    sourceDedupBrowserTitle,
    report.suites[0].suites[0].specs[0].title,
  );
  requireSourceDedupBrowserReport(report);
  const spec = (r) => r.suites[0].suites[0].specs[0];
  const result = (r) => spec(r).tests[0];
  for (const mutate of [
    (r) => {
      r.suites = [];
    },
    (r) => {
      r.stats.skipped = 1;
    },
    (r) => {
      r.stats.expected = 0;
    },
    (r) => {
      r.stats.flaky = 1;
    },
    (r) => {
      r.stats.unexpected = 1;
    },
    (r) => {
      r.errors.push({ message: "runner error" });
    },
    (r) => {
      spec(r).title += " other";
    },
    (r) => {
      spec(r).file = "other.spec.ts";
    },
    (r) => {
      result(r).projectName = "other";
    },
    (r) => {
      result(r).expectedStatus = "failed";
    },
    (r) => {
      result(r).status = "skipped";
    },
    (r) => {
      result(r).results[0].status = "skipped";
    },
    (r) => {
      result(r).results.unshift({ status: "failed" });
    },
    (r) => {
      result(r).results.push({ status: "passed" });
    },
    (r) => {
      spec(r).tests.push(result(r));
    },
  ]) {
    const bad = structuredClone(report);
    mutate(bad);
    assert.throws(() => requireSourceDedupBrowserReport(bad));
  }
  assert.throws(() => requireSourceDedupBrowserReport(undefined));
});

const privateMarker = "SYNTHETIC_PRIVATE_MARKER";
const suitePath = "report.suites[0].suites[0]";
const specPath = suitePath + ".specs[0]";
const testPath = specPath + ".tests[0]";
const leaf = (r) => r.suites[0].suites[0];
const spec = (r) => leaf(r).specs[0];
const browserTest = (r) => spec(r).tests[0];

function assertFieldError(report, field, type) {
  assert.throws(() => requireSourceDedupBrowserReport(report), {
    message:
      "Invalid source-dedup receipt field " + field + ": expected " + type,
  });
}

const collections = [
  ["report.suites", (r) => r, "suites"],
  ["report.suites[0].suites", (r) => r.suites[0], "suites"],
  [suitePath + ".specs", leaf, "specs"],
  [specPath + ".tests", spec, "tests"],
  [testPath + ".results", browserTest, "results"],
  ["report.errors", (r) => r, "errors"],
];

for (const [field, parent, key] of collections) {
  test("malformed collection identifies " + field, () => {
    for (const value of [
      {},
      { length: 1, 0: { status: "passed" } },
      4,
      false,
      "",
      privateMarker,
      null,
    ]) {
      const report = passingReceipt();
      parent(report)[key] = value;
      assertFieldError(report, field, "array");
    }
  });
}

test("array-like results cannot masquerade as a passing run", () => {
  const report = passingReceipt();
  browserTest(report).results = { length: 1, 0: { status: "passed" } };
  assertFieldError(report, testPath + ".results", "array");
});

for (const [field, parent, key, index] of [
  ["report.suites[0]", (r) => r, "suites", 0],
  [suitePath, (r) => r.suites[0], "suites", 0],
  [specPath, leaf, "specs", 0],
  [testPath, spec, "tests", 0],
  [testPath + ".results[0]", browserTest, "results", 0],
]) {
  test("malformed entry identifies " + field, () => {
    for (const value of [null, [], 4, false, privateMarker]) {
      const report = passingReceipt();
      parent(report)[key][index] = value;
      assertFieldError(report, field, "object");
    }
  });
}

test("malformed root or stats identifies the object field", () => {
  for (const value of [undefined, null, [], 4, false, privateMarker]) {
    assertFieldError(value, "report", "object");
    const report = passingReceipt();
    report.stats = value;
    assertFieldError(report, "report.stats", "object");
  }
});

test("missing mandatory suites or results identifies the collection", () => {
  for (const [field, parent, key] of [
    ["report.suites", (r) => r, "suites"],
    [testPath + ".results", browserTest, "results"],
  ]) {
    const report = passingReceipt();
    delete parent(report)[key];
    assertFieldError(report, field, "array");
  }
});

test("malformed sibling cannot hide behind a passing case", () => {
  const report = passingReceipt();
  report.suites.push({ specs: {} });
  assertFieldError(report, "report.suites[1].specs", "array");
});

test("optional omitted and empty collections preserve passing receipts", () => {
  const report = passingReceipt();
  report.suites[0].specs = [];
  leaf(report).suites = [];
  leaf(report).specs.push({}, { tests: [] });
  report.suites.push({}, { suites: [] });
  requireSourceDedupBrowserReport(report);
  report.suites.push(structuredClone(report.suites[0]));
  assert.throws(() => requireSourceDedupBrowserReport(report), {
    message:
      "Expected exactly one actual passing browser test: " +
      sourceDedupBrowserTitle,
  });
});

test("receipt CLI identifies invalid JSON and read failures without leaking contents", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "vera-source-dedup-receipt-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const checker = fileURLToPath(
    new URL("./check-source-dedup-browser-report.mjs", import.meta.url),
  );
  const run = (name) =>
    spawnSync(process.execPath, [checker, join(dir, name)], {
      encoding: "utf8",
    });
  writeFileSync(join(dir, "good.json"), JSON.stringify(passingReceipt()));
  const ok = run("good.json");
  assert.equal(ok.error, undefined);
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stderr, "");
  assert.equal(
    ok.stdout.trim(),
    "VERIFIED BROWSER TEST: Research #275 simultaneous contributor adds and source navigation",
  );

  for (const [name, contents, diagnostic] of [
    [
      "truncated.json",
      '{"private":"' + privateMarker + '",',
      "Invalid JSON in source-dedup receipt file",
    ],
    [
      "invalid.json",
      privateMarker,
      "Invalid JSON in source-dedup receipt file",
    ],
    ["missing.json", undefined, "Cannot read source-dedup receipt file"],
    [
      "malformed.json",
      JSON.stringify({
        ...passingReceipt(),
        suites: [{ specs: privateMarker }],
      }),
      "Invalid source-dedup receipt field report.suites[0].specs: expected array",
    ],
  ]) {
    if (contents !== undefined) writeFileSync(join(dir, name), contents);
    const bad = run(name);
    assert.equal(bad.error, undefined);
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.ok(bad.stderr.includes(diagnostic), bad.stderr);
    if (name !== "malformed.json")
      assert.ok(bad.stderr.includes(join(dir, name)), bad.stderr);
    assert.ok(!bad.stderr.includes(privateMarker), bad.stderr);
    assert.doesNotMatch(bad.stderr, /VERIFIED BROWSER TEST/);
  }
});

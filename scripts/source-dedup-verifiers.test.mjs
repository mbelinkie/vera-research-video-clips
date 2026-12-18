import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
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

test("browser result guard rejects empty, skipped, wrong or flaky named results", () => {
  const report = {
    stats: { expected: 1, skipped: 0, unexpected: 0, flaky: 0 },
    errors: [],
    suites: [
      {
        suites: [
          {
            specs: [
              {
                title: sourceDedupBrowserTitle,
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
      spec(r).tests.push(result(r));
    },
  ]) {
    const bad = structuredClone(report);
    mutate(bad);
    assert.throws(() => requireSourceDedupBrowserReport(bad));
  }
  assert.throws(() => requireSourceDedupBrowserReport(undefined));
});

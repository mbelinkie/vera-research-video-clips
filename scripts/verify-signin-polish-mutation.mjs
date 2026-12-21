// #567: demonstrate that the real browser regression rejects the original
// tracking, then restore the exact candidate. Only in the managed checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { assertMutationCheckout } from "./run-verifiers.mjs";

const sha = assertMutationCheckout(process.cwd(), process.env);
const file = "apps/web/src/styles.css";
const original = readFileSync(file, "utf8");
const rule = `/* TL1104 r2 sign-in titles use normal tracking, not the legacy h1 rule. */
.research-frame-page--signin-polish [data-signin] [data-si-title] {
  letter-spacing: normal;
}

`;
assert.equal(original.split(rule).length, 2, "unique mutation anchor");

function build() {
  const result = spawnSync("npm", ["run", "build:web"], { stdio: "inherit" });
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, 0, "web build");
}

function specs(suite) {
  return [...(suite.specs ?? []), ...(suite.suites ?? []).flatMap(specs)];
}

function run(label, mutant) {
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/@playwright/test/cli.js",
      "test",
      "--config",
      "playwright.auth.config.ts",
      "--grep",
      "Research #567 signed-out tracking and keyboard login",
      "--workers=1",
      "--reporter=json",
    ],
    { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  console.log(label, "exit", result.status, result.stdout);
  if (result.stderr) console.error(result.stderr);
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, mutant ? 1 : 0, label);
  const report = JSON.parse(result.stdout);
  const cases = report.suites.flatMap(specs);
  assert.equal(cases.length, 2, "both viewports must run");
  for (const item of cases) {
    assert.match(
      item.title,
      /Research #567 signed-out tracking and keyboard login/,
    );
    assert.equal(item.tests.length, 1, label);
    const [test] = item.tests;
    assert.equal(test.results.length, 1, label);
    const [attempt] = test.results;
    assert.equal(attempt.status, mutant ? "failed" : "passed", label);
    if (mutant) {
      const errors = (attempt.errors ?? [])
        .map((error) => error.message)
        .join("\n");
      assert.match(errors, /letter-spacing/, label);
      assert.match(errors, /-0\.84px/, label);
    }
  }
}

try {
  build();
  run("unmodified candidate", false);
  try {
    writeFileSync(file, original.replace(rule, ""));
    build();
    run("original title tracking restored (mutation)", true);
  } finally {
    writeFileSync(file, original);
    build();
  }
  run("restored candidate", false);
} finally {
  writeFileSync(file, original);
  assertMutationCheckout(process.cwd(), process.env, sha);
}

// Ticket #320 acceptance: execute only in the disposable managed Linux checkout.
// These are deliberate one-at-a-time negative controls, not product changes.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, realpathSync } from "node:fs";

assert.ok(realpathSync(process.cwd()).startsWith("/tmp/"));
assert.equal(process.env.CI, "1");
const gitStatus = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" }).trim();
assert.equal(gitStatus(), "");
const unit = "apps/web/src/add-source-dialog.test.ts";
const values = "apps/web/src/lifted/offline-source-values.test.ts";
const add = "apps/web/src/add-source-dialog.tsx";
const runUnit = (file, name) => [
  "node_modules/vitest/vitest.mjs",
  "run",
  "--maxWorkers=1",
  file,
  "-t",
  name,
];
const cases = [
  {
    name: "verified receipt source/project",
    file: "apps/web/src/research-library-data.ts",
    from: "if (item.projectId !== projectId || (sourceId && item.sourceId !== sourceId))",
    to: "if (false)",
    argv: runUnit(unit, "rejects mismatched quote responses"),
    expected: "rejects mismatched quote responses",
  },
  {
    name: "same-source reuse",
    file: add,
    from: "if (!id) {",
    to: "if (!id || existingSourceId) {",
    argv: runUnit(unit, "reuses source for another quote"),
    expected: "reuses source for another quote",
  },
  {
    name: "write permission",
    file: add,
    from: "if (!canWrite || signal.aborted) return;",
    to: "if (signal.aborted) return;",
    argv: runUnit(unit, "refuses writes without permission"),
    expected: "refuses writes without permission",
  },
  {
    name: "late cancelled receipt",
    file: add,
    from: "if (!signal.aborted) return item;",
    to: "return item;",
    argv: runUnit(unit, "does not return a late quote receipt"),
    expected: "does not return a late quote receipt",
  },
  {
    name: "offline receipt scope",
    file: "apps/web/src/lifted/offline-source-values.ts",
    from: "return receipt && matches(source, receipt) ? receipt.id : undefined;",
    to: "return receipt?.id;",
    argv: runUnit(values, "scopes receipts and list rows"),
    expected: "scopes receipts and list rows",
  },
  {
    name: "exact saved row focus",
    file: "apps/web/src/offline-source-workspace.tsx",
    from: "row.focus();",
    to: "root.current?.querySelector<HTMLElement>('[data-lq]')?.blur();",
    argv: [
      "node_modules/@playwright/test/cli.js",
      "test",
      "tests/e2e/research-catalog.spec.ts",
      "--grep",
      "Typed Add keeps one source.*1280x800",
    ],
    expected: "toBeFocused",
  },
];
for (const check of cases) {
  const original = readFileSync(check.file, "utf8");
  assert.equal(original.split(check.from).length, 2, check.name);
  let result;
  try {
    writeFileSync(check.file, original.replace(check.from, check.to));
    result = spawnSync(process.execPath, check.argv, {
      encoding: "utf8",
      timeout: 180_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
  } finally {
    writeFileSync(check.file, original);
  }
  assert.equal(gitStatus(), "", "mutation must be restored");
  assert.ifError(result.error);
  assert.equal(result.status, 1, check.name);
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  assert.ok(output.includes(check.expected), check.name);
  assert.match(output, /AssertionError|Error: expect\(/, check.name);
  console.log("MUTATION REJECTED AND RESTORED: " + check.name);
}

// Opt-in verification in the managed disposable Linux checkout only.
// Read the structured Vitest report, not its human-readable summary.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

assert.equal(process.platform, "linux");
assert.ok(realpathSync(process.cwd()).startsWith("/tmp/"));

function requireClean() {
  const result = spawnSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "", "Require a clean disposable checkout");
}

const preflight = "apps/local-agent/src/export-storage-preflight";
const localFiles = "apps/local-agent/src/local-files";
const app = "apps/local-agent/src/app";
const routeFilter =
  "preserves the fixed relink error through the clip_library preflight route without leaking provider text";

const cases = [
  {
    name: "numeric-only candidate status",
    file: preflight,
    before: "error.statusCode === 404",
    after: 'String(error.statusCode) === "404"',
    test: preflight,
    filter: "does not classify candidate failures with status 404",
    testDeclaration: "does not classify candidate failures with status %s",
    assertion:
      "await expect(f.service.prepare(f.input)).rejects.toBe(failure);",
    evidence: /candidate not found/,
  },
  {
    name: "confirmed relink classification",
    file: preflight,
    before: 'result.kind === "relink_required"',
    after: 'result.kind !== "not_local"',
    test: preflight,
    filter:
      "preserves the original 404 identity when the classifier returns available",
    testDeclaration:
      "preserves the original 404 identity when the classifier returns %s",
    assertion:
      "await expect(f.service.prepare(f.input)).rejects.toBe(f.error);",
    evidence: /candidate not found/,
  },
  {
    name: "authenticated profile binding",
    file: localFiles,
    before: "userId: profile.id, signal",
    after: "userId: input.clipId, signal",
    test: localFiles,
    filter: "binds the export classifier to the authenticated profile",
    testDeclaration: "binds the export classifier to the authenticated profile",
    assertion: "expect(f.get).toHaveBeenCalledExactlyOnceWith(key);",
  },
  {
    name: "exact public error code",
    file: app,
    before: '  "local_original_relink_required",\n',
    after: '  "unused_relink_code",\n',
    test: preflight,
    filter: routeFilter,
    testDeclaration:
      "preserves the fixed relink error through the %s preflight route",
    assertion: "expect(response.json()).toMatchObject({",
  },
  {
    name: "fixed safe error message",
    file: app,
    before: "return LocalOriginalRelinkMessage;",
    after: "return message ?? LocalOriginalRelinkMessage;",
    test: preflight,
    filter: routeFilter,
    testDeclaration:
      "preserves the fixed relink error through the %s preflight route",
    assertion: "expect(untrusted.json().error).toEqual({",
  },
];

requireClean();
const scratch = mkdtempSync(join(tmpdir(), "research-207-mutations-"));

// Vitest JSON serializes some assertion errors as "Error: expected ..."
// and can omit the object diff. Bind evidence to the actual assertion line
// in the named test instead of relying on the error class or diff rendering.
function assertionSite(item) {
  const file = item.test + ".test.ts";
  const lines = readFileSync(file, "utf8").split("\n");
  const declaration = lines.findIndex((line) =>
    line.includes(item.testDeclaration),
  );
  assert.ok(declaration >= 0, item.testDeclaration);
  const line = lines.findIndex(
    (line, index) => index > declaration && line.includes(item.assertion),
  );
  assert.ok(line > declaration, item.assertion);
  return file + ":" + (line + 1) + ":";
}

function run(item, index, mutant) {
  const report = join(
    scratch,
    `${index}-${mutant ? "mutant" : "restored"}.json`,
  );
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      item.test + ".test.ts",
      "--maxWorkers=1",
      "-t",
      item.filter + (item.name === "numeric-only candidate status" ? "$" : ""),
      "--reporter=json",
      "--outputFile",
      report,
    ],
    { stdio: "inherit" },
  );
  console.log(
    `${item.name} ${mutant ? "mutant" : "restored"}: exit=${result.status}`,
  );
  assert.ok(!result.error && !result.signal && result.status !== null);
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const matching = parsed.testResults
    .flatMap((suite) => suite.assertionResults)
    .filter(
      (test) =>
        test.fullName.includes(item.filter) &&
        ["passed", "failed"].includes(test.status),
    );
  assert.equal(matching.length, 1, "Expected exactly one named regression");
  const test = matching[0];
  if (mutant) {
    const failure = test.failureMessages.join("\n");
    console.log(failure);
    assert.equal(result.status, 1);
    assert.equal(parsed.numFailedTests, 1);
    assert.equal(test.status, "failed");
    assert.equal(parsed.success, false);
    assert.match(failure, /^(?:AssertionError|Error): [^\n]*expected\b/im);
    assert.ok(
      failure.includes(assertionSite(item)),
      "Mutation failed outside its intended assertion: " + assertionSite(item),
    );
    if (item.evidence) {
      assert.match(failure, item.evidence, "Unexpected assertion diagnostic");
    }
  } else {
    assert.equal(result.status, 0);
    assert.equal(parsed.success, true);
    assert.equal(test.status, "passed");
  }
}

try {
  for (const [index, item] of cases.entries()) {
    const file = item.file + ".ts";
    const original = readFileSync(file, "utf8");
    assert.equal(original.split(item.before).length, 2, item.name);
    try {
      writeFileSync(file, original.replace(item.before, item.after));
      run(item, index, true);
    } finally {
      writeFileSync(file, original);
    }
    requireClean();
    run(item, index, false);
    requireClean();
  }
  console.log(
    "All five #207 mutants failed at their intended assertions; restored regressions passed.",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

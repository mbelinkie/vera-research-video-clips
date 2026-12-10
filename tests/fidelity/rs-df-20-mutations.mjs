// Run only in Conductor's disposable, locked Linux validation checkout.
// The normal suites run before this command and again in the aggregate gate.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";

assert.equal(process.platform, "linux");
assert.ok(realpathSync(process.cwd()).startsWith("/tmp/"));
const gitStatus = () => {
  const result = spawnSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
assert.equal(gitStatus(), "", "Mutation checkout must be clean");

const guardFile = "apps/web/src/source-action-guards.ts";
const discussionFile = "apps/web/src/source-discussion.tsx";
const unit = (name) => [
  "node_modules/vitest/vitest.mjs",
  "run",
  "--maxWorkers=1",
  "apps/web/src/source-action-guards.test.ts",
  "-t",
  name,
];
const browser = (name) => [
  "node_modules/@playwright/test/cli.js",
  "test",
  "tests/e2e/research-catalog.spec.ts",
  "--workers=1",
  "--reporter=list",
  "--grep",
  name,
];
const admission = "admits only a current authorized idle view";
const mutations = [
  [guardFile, "scope.canHide &&", "true &&", unit(admission), admission],
  [
    guardFile,
    "source.projectId === scope.projectId &&",
    "true &&",
    unit(admission),
    admission,
  ],
  [guardFile, "!busy", "true", unit(admission), admission],
  [
    guardFile,
    "if ((saved.hidden === true) !== hidden)",
    "if (false)",
    unit("requires the requested visibility"),
    "requires the requested visibility",
  ],
  [
    guardFile,
    "if (receipt.id !== expectedId)",
    "if (false)",
    unit("requires the exact submitted comment id"),
    "requires the exact submitted comment id",
  ],
  [
    discussionFile,
    'if (!saved) throw new Error("Read receipt did not match the source.");',
    "if (!saved) { /* mutation: accept wrong scope */ }",
    browser("dismisses source comments on read failure"),
    "dismisses source comments on read failure",
  ],
  [
    discussionFile,
    "{canWrite && page.data?.canReply && (",
    "{page.data?.canReply && (",
    browser("RS-DF-20 viewer cannot change visibility at 1280"),
    "RS-DF-20 viewer cannot change visibility at 1280",
  ],
  [
    discussionFile,
    'setError(researchError(caught, "Unable to post your reply."));',
    '{ setDraft(""); setError(researchError(caught, "Unable to post your reply.")); }',
    browser("RS-DF-20 preserves literal mention and retry identity at 1280"),
    "RS-DF-20 preserves literal mention and retry identity at 1280",
  ],
];

for (const [file, original, replacement, args, name] of mutations) {
  const bytes = readFileSync(file);
  const source = bytes.toString("utf8");
  assert.equal(
    source.split(original).length,
    2,
    `Mutation anchor: ${original}`,
  );
  console.log(`MUTATION ${file}: ${original} -> ${replacement}`);
  try {
    writeFileSync(file, source.replace(original, replacement));
    const result = spawnSync(process.execPath, args, {
      encoding: "utf8",
      env: { ...process.env, CI: "1", FORCE_COLOR: "0" },
      maxBuffer: 8 * 1024 * 1024,
      timeout: 180_000,
    });
    const output = (result.stdout ?? "") + (result.stderr ?? "");
    console.log(output);
    assert.ifError(result.error);
    assert.equal(result.status, 1, `Mutant did not fail: ${name}`);
    assert.ok(output.includes(name), `Missing target test: ${name}`);
    assert.match(
      output,
      /AssertionError|Error: expect\(/,
      "Failure must be a test assertion, not infrastructure",
    );
  } finally {
    writeFileSync(file, bytes);
    assert.deepEqual(readFileSync(file), bytes);
    assert.equal(gitStatus(), "", "Tracked mutation was not restored");
  }
}
console.log("All RS-DF-20 mutants rejected; exact tracked bytes restored.");

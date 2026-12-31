// Run only inside Conductor's disposable, pinned Linux validation checkout.
// The author mutation can be skipped when its exact source evidence is retained.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = realpathSync(process.cwd());
assert.equal(process.platform, "linux");
assert.ok(root.startsWith("/tmp/vera-validation-managed-"));
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
assert.equal(git("status", "--porcelain"), "");
const sha = git("rev-parse", "HEAD");
const file = "packages/catalog/src/project-library.ts";
const original = readFileSync(file, "utf8");
const page = "keeps page notes on exact captures";
const quote = "annotates the exact quote";
const where =
  "WHERE project_id=$1 AND capture_id=$2 AND actor_id=$3\n             AND kind IN ('page','quote') FOR UPDATE";
const mutations = [
  {
    name: "capture author",
    old: where,
    replacement: where.replace("actor_id=$3", "($3::uuid IS NOT NULL)"),
    pattern: page,
    expected: "expected 200 to be 404",
  },
  {
    name: "capture project",
    old: where,
    replacement: where.replace("project_id=$1", "($1::uuid IS NOT NULL)"),
    pattern: page,
    expected: "to be 404",
  },
  {
    name: "note compare and set",
    old: "current !== input.note.expected &&",
    replacement: "false &&",
    pattern: page,
    expected: "expected 200 to be 409",
  },
  {
    name: "quote topic cap",
    old: "new Set([...existing, ...added.map(normalizeTagName)]).size > 50",
    replacement: "false",
    pattern: quote,
    expected: "expected 200 to be 409",
  },
];
const skipAuthor = process.argv.slice(2).includes("--author-evidence-retained");
const selected = skipAuthor ? mutations.slice(1) : mutations;
function run(pattern) {
  const started = Date.now();
  const result = spawnSync(
    resolve("node_modules/.bin/vitest"),
    [
      "run",
      "--maxWorkers=1",
      "apps/cloud-api/src/chrome-connection.test.ts",
      "-t",
      pattern,
    ],
    { encoding: "utf8", timeout: 180_000 },
  );
  const output = (result.stdout ?? "") + (result.stderr ?? "");
  console.log(
    `pattern=${pattern} exit=${result.status} elapsed=${Date.now() - started}ms\n${output}`,
  );
  assert.ifError(result.error);
  return { status: result.status, output };
}
console.log(`SHA ${sha}; selected mutations: ${selected.length}`);
try {
  for (const { name, old, replacement, pattern, expected } of selected) {
    assert.equal(original.split(old).length, 2, `unique target: ${name}`);
    console.log(`MUTATION ${name}`);
    writeFileSync(file, original.replace(old, replacement));
    const result = run(pattern);
    assert.equal(result.status, 1, name);
    assert.match(result.output, /AssertionError/, name);
    assert.ok(result.output.includes(expected), name);
    writeFileSync(file, original);
    console.log(`RESTORED SOURCE ${name}`);
  }
} finally {
  writeFileSync(file, original);
}
// One restored run covers both original guards, including the earlier author
// mutation whose isolated restoration hit the PGlite migration hook timeout.
assert.equal(run(`${page}|${quote}`).status, 0, "restored source");
assert.equal(git("status", "--porcelain"), "");
assert.equal(git("rev-parse", "HEAD"), sha);
console.log(`SERVER_MUTATIONS_CAUGHT=${selected.length}; RESTORED=PASS`);

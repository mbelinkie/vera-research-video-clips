// Run only in the managed disposable Linux checkout, with its shared slot held.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";

assert.ok(
  process.platform === "linux" && realpathSync(".").startsWith("/tmp/"),
);
assert.equal(process.env.CI, "1");

const path = "apps/web/src/add-source-dialog.tsx";
const original = readFileSync(path, "utf8");
const unit = [
  "exec",
  "--",
  "vitest",
  "run",
  "apps/web/src/add-source-dialog.test.ts",
];
const browser = [
  "run",
  "test:e2e",
  "--",
  "tests/e2e/research-catalog.spec.ts",
  "--grep",
  "Add dialog URL handoff and cancel: example[.]org/news/cooling-centers at 1280x800",
];

function run(args, expectedFailure) {
  const result = spawnSync("npm", args, {
    encoding: "utf8",
    env: { ...process.env, NO_COLOR: "1" },
    maxBuffer: 16 * 1024 * 1024,
  });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  console.log(`npm ${args.join(" ")} exited ${result.status}\n${output}`);
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  if (expectedFailure) {
    assert.equal(result.status, 1);
    for (const pattern of expectedFailure) assert.match(output, pattern);
  } else {
    assert.equal(result.status, 0);
  }
}

function mutate(from, to, args, expectedFailure) {
  assert.equal(original.split(from).length, 2, "exactly one mutation site");
  try {
    writeFileSync(path, original.replace(from, to));
    run(args, expectedFailure);
  } finally {
    writeFileSync(path, original);
  }
  assert.equal(readFileSync(path, "utf8"), original);
  run(args);
}

// First prove the unmodified test environment works. Then reproduce the old
// trim-only helper and separately the old raw launch argument. Require the
// reported URL assertion to fail, not just any nonzero test exit.
run(unit);
run(browser);
mutate(
  '  const value = text.trim();\n  if (action !== "web"',
  '  const value = text.trim();\n  return value;\n  if (action !== "web"',
  unit,
  [
    /hands off example\.org\/news\/cooling-centers/,
    /https:\/\/example\.org\/news\/cooling-centers/,
  ],
);
mutate("      linkHandoffUrl(action, url),", "      url.trim(),", browser, [
  /Expected:\s*"https:\/\/example\.org\/news\/cooling-centers"/,
  /Received:\s*"example\.org\/news\/cooling-centers"/,
]);

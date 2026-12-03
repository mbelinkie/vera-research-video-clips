// Run only in a disposable, Linux-local, locked-dependency checkout under the
// shared validation slot. Restore the source even if a mutant survives.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";

assert.equal(process.platform, "linux");
assert.ok(realpathSync(process.cwd()).startsWith("/tmp/"));
const git = (...args) => {
  const result = spawnSync("git", args, { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
};
assert.equal(git("status", "--porcelain"), "");
const path = "apps/web/src/audio-player.tsx";
const original = readFileSync(path, "utf8");
const cases = [
  {
    name: "retry limit",
    guard: "      retried.current === originalUrl",
    replacement: "      false",
    filter: "local audio original retry: Library, persistent",
    intended: (attempts, released) => attempts > 2 && released,
  },
  {
    name: "newer completed check",
    guard: "      originalChecks <= failedAt.current ||\n",
    replacement: "",
    filter: "local audio original retry: Library, transient",
    intended: (attempts, released) => attempts > 1 && !released,
  },
  {
    name: "no retry (pre-fix behavior)",
    guard: "      retried.current === originalUrl",
    replacement: "      true",
    filter: "local audio original retry: Library, transient",
    intended: (attempts, released) => attempts === 1 && released,
  },
];
for (const { name, guard, replacement, filter, intended } of cases) {
  assert.equal(original.split(guard).length, 2, `${name}: guard changed`);
  const began = Date.now();
  try {
    writeFileSync(path, original.replace(guard, replacement));
    const result = spawnSync(
      "npm",
      [
        "run",
        "test:e2e",
        "--",
        "tests/e2e/research-catalog.spec.ts",
        "--project=chromium",
        "--workers=1",
        "--reporter=line",
        "-g",
        filter,
      ],
      { encoding: "utf8", env: { ...process.env, CI: "1" } },
    );
    const output = (result.stdout ?? "") + (result.stderr ?? "");
    console.log(output);
    assert.equal(result.status, 1, `${name}: expected test failure`);
    assert.match(output, /1 failed/u, `${name}: expected one failed test`);
    const evidence = output.match(
      /audio retry failure: attempts=(\d+) released=(true|false)/u,
    );
    assert.ok(evidence, `${name}: missing failure-state evidence`);
    assert.ok(
      intended(Number(evidence[1]), evidence[2] === "true"),
      `${name}: unexpected failure state ${evidence[0]}`,
    );
    console.log(`${name}: killed (${Date.now() - began} ms), ${evidence[0]}`);
  } finally {
    writeFileSync(path, original);
  }
  assert.equal(git("status", "--porcelain"), "", "mutant left dirty checkout");
}

// Opt-in: only run in the shared-slot managed disposable Linux checkout.
// Each mutant must fail at its specific assertion, not at setup or compilation.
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
function clean() {
  const result = spawnSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "", "Require a clean disposable checkout");
}

const file = "apps/local-agent/src/local-files.ts";
const route = '  app.get(base + "/:sourceId/playable",';
const auth =
  "preserves original-route refusals for missing native action and other users";
const relink =
  "refuses a moved or replaced original with the same relink error";
const chunks =
  "checks every emitted playback chunk and the completed descriptor";
const offsets =
  "refuses invalid offsets, duplicate or unknown keys and unverified durations";
const cases = [
  {
    name: "native action",
    before: "    requireNativeAction(request);",
    after: "    void request;",
    filter: auth,
    failure: /expected 200 to be 401/i,
  },
  {
    name: "verified original identity",
    before:
      "const original = await resolveOriginal(location, identity, signal);",
    after: "const original = await openOriginal(location!);",
    filter: relink,
    failure: /expected 200 to be 409/i,
  },
  {
    name: "per-chunk content verification",
    before: "yield* streamVerified(playback.stream, original);",
    after: "yield* playback.stream;",
    filter: chunks,
    failure: /to be called 3 times, but got 1 times/i,
  },
  {
    name: "final descriptor verification",
    before: "await original.checkContent();",
    after: "void original;",
    filter: chunks,
    failure: /to be called 3 times, but got 2 times/i,
  },
  {
    name: "video source restriction",
    before:
      '    if (source.kind !== "local_video")\n      throw fileError(404, "This source is not a local video.");',
    after: "    void source;",
    filter: auth,
    failure: /expected (422|500|200) to be 404/i,
  },
  {
    name: "upper seek bound",
    before: "seconds > durationMs / 1000",
    after: "false",
    wholeFile: true,
    filter: offsets,
    failure: /expected (200|500) to be 400/i,
  },
];

clean();
const original = readFileSync(file, "utf8");
const start = original.indexOf(route);
assert.ok(start >= 0);
const end = original.indexOf("\n  app.post(", start);
assert.ok(end > start);
const scratch = mkdtempSync(join(tmpdir(), "research-203-mutations-"));

function run(item, index, mutant) {
  const report = join(
    scratch,
    `${index}-${mutant ? "mutant" : "restored"}.json`,
  );
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "apps/local-agent/src/local-files.test.ts",
    "--maxWorkers=1",
    "-t",
    item.filter,
    "--reporter=json",
    "--outputFile",
    report,
  ];
  const began = Date.now();
  const result = spawnSync(process.execPath, args, { stdio: "inherit" });
  console.log(
    `${item.name} ${mutant ? "mutant" : "restored"}: exit=${result.status} elapsedMs=${Date.now() - began}`,
  );
  assert.ok(!result.error && !result.signal && result.status !== null);
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const tests = parsed.testResults.flatMap((suite) => suite.assertionResults);
  const matching = tests.filter((test) => test.fullName.includes(item.filter));
  assert.equal(matching.length, 1, "Expected exactly one named regression");
  const test = matching[0];
  if (mutant) {
    const failure = test.failureMessages.join("\n");
    console.log(failure);
    assert.equal(result.status, 1);
    assert.equal(parsed.numFailedTests, 1);
    assert.equal(test.status, "failed");
    assert.match(
      failure,
      item.failure,
      "Mutant failed for an unintended reason",
    );
  } else {
    assert.equal(result.status, 0);
    assert.equal(parsed.success, true);
    assert.equal(test.status, "passed");
  }
}

try {
  for (const [index, item] of cases.entries()) {
    const section = item.wholeFile ? original : original.slice(start, end);
    assert.equal(section.split(item.before).length, 2, item.name);
    const changed = section.replace(item.before, item.after);
    const mutant = item.wholeFile
      ? changed
      : original.slice(0, start) + changed + original.slice(end);
    try {
      writeFileSync(file, mutant);
      run(item, index, true);
    } finally {
      writeFileSync(file, original);
    }
    clean();
    run(item, index, false);
    clean();
  }
  console.log(
    "All #203 mutants failed at their intended assertions; restored regressions passed.",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

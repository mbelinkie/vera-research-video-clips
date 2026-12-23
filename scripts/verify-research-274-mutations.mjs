// Test-only guard sensitivity in the disposable managed checkout. Never
// mutate the retained branch; require the named assertion, not merely exit 1.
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
const library = "packages/catalog/src/project-library.ts";
const catalog = "packages/catalog/src/index.ts";
const sourceReason = "packages/catalog/src/source-reason.ts";
const libraryTest = "apps/cloud-api/src/library.test.ts";
const optimistic =
  "logs and edits each kind with project-scoped lookup and optimistic versions";
const reuse =
  "reuses legacy and concurrent article sources within a project and honors URL edits";
const clip =
  "shares YouTube source identity and transcript-backed clips with the legacy API";

const cases = [
  {
    name: "source optimistic version",
    file: library,
    changes: [
      [
        'if (current.version !== input.expectedVersion)\n        throw await editorialConflict(\n          tx,\n          "library_sources",',
        'if (current.version < input.expectedVersion)\n        throw await editorialConflict(\n          tx,\n          "library_sources",',
      ],
      [
        "version=version+1, editorial_actor_id=$8, editorial_version=version+1\n        WHERE project_id=$1 AND id=$2 AND version=$3 RETURNING id",
        "version=version+1, editorial_actor_id=$8, editorial_version=version+1\n        WHERE project_id=$1 AND id=$2 AND version >= $3 RETURNING id",
      ],
    ],
    test: libraryTest,
    filter: optimistic,
    assertion: "expect(stale.statusCode).toBe(409);",
  },
  {
    name: "source create payload identity",
    file: library,
    changes: [
      [
        "if (existing && existing.create_fingerprint !== retry.fingerprint)",
        "if (existing && false)",
      ],
    ],
    test: libraryTest,
    filter: reuse,
    assertion: "expect(changed.statusCode).toBe(409);",
  },
  {
    name: "canonical reuse disposition",
    file: library,
    changes: [
      ['return result(match, "reused");', 'return result(match, "created");'],
    ],
    test: libraryTest,
    filter: reuse,
    assertion: "expect(response.statusCode, response.body).toBe(status);",
  },
  {
    name: "legacy clip actor identity",
    file: catalog,
    changes: [["prior.created_by !== actor.userId ||", "false ||"]],
    test: libraryTest,
    filter: clip,
    assertion: "expect(otherActor.statusCode).toBe(409);",
  },
  {
    name: "legacy clip payload identity",
    file: catalog,
    changes: [["prior.request_sha256 !== requestFingerprint) ||", "false) ||"]],
    test: libraryTest,
    filter: clip,
    assertion: "expect(changedClip.statusCode).toBe(409);",
  },
  {
    name: "Why revision",
    file: sourceReason,
    changes: [
      [
        "expectedReasonVersion !== Number(current.youtube_reason_version)",
        "expectedReasonVersion === -1",
      ],
      ["AND youtube_reason_version=$5", "AND youtube_reason_version >= $5"],
    ],
    test: "apps/cloud-api/src/browser-auth/routes.test.ts",
    filter:
      "keeps one project reason and independent YouTube moments across replays",
    assertion: "expect(stale.statusCode, stale.body).toBe(409);",
  },
  {
    name: "item topic links",
    file: library,
    changes: [
      [
        "await addTopics(tx, legacy, projectId, id, input.topics, now);",
        "await addTopics(tx, legacy, projectId, id, [], now);",
      ],
    ],
    test: libraryTest,
    filter: optimistic,
    assertion: 'await editor.read("PATCH", url, {',
    // The matcher starts on a later line than the request expression.
    occurrence: 2,
  },
  {
    name: "deliberate save key rotation",
    file: "apps/web/src/save-intent.ts",
    changes: [["previous?.fingerprint === fingerprint", "Boolean(previous)"]],
    test: "apps/web/src/save-intent.test.ts",
    filter:
      "replays an unchanged attempted create, rotates changed payloads and allows a fresh identical intentional create",
    assertion: "expect(changed.key).not.toBe(initial.key);",
  },
  {
    name: "draft explicit review",
    file: "apps/chrome-extension/confirm.js",
    changes: [
      [
        "reviewedWhy = { projectId, version: latest.reasonVersion };",
        "reviewedWhy = { projectId, version: latest.reasonVersion };\n    reasonConflicts.delete(projectId);\n    syncYouTubeSubmit();",
      ],
    ],
    test: "apps/chrome-extension/test/confirmation.test.ts",
    filter:
      "retains a refused Why draft and requires explicit review before retry",
    assertion: 'expect(fixture.byId("submit").disabled).toBe(true);',
    occurrence: 2,
  },
];

function clean() {
  const result = spawnSync("git", ["status", "--porcelain"], {
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "", "Expected an unchanged tracked checkout");
}
function sites(item) {
  const lines = readFileSync(item.test, "utf8").split("\n");
  const start = lines.findIndex((line) => line.includes(item.filter));
  assert.ok(start >= 0, item.filter);
  const matches = lines.flatMap((line, index) =>
    index > start && line.includes(item.assertion) ? [index] : [],
  );
  assert.ok(matches.length, item.assertion);
  // For the Topic test the assertion chain spans several lines.
  const line = matches[item.occurrence ? item.occurrence - 1 : 0];
  assert.notEqual(line, undefined);
  if (item.name === "item topic links") {
    const matcher = lines.findIndex(
      (s, i) => i > line && i < line + 8 && s.includes("toMatchObject"),
    );
    assert.ok(matcher > line);
    return [line, matcher].map((n) => item.test + ":" + (n + 1) + ":");
  }
  return [item.test + ":" + (line + 1) + ":"];
}

// Read-only preparation check; it never writes or runs a mutant.
if (process.argv.includes("--check-anchors")) {
  for (const item of cases) {
    const source = readFileSync(item.file, "utf8");
    for (const [before] of item.changes)
      assert.equal(
        source.split(before).length,
        2,
        item.name + ": mutation anchor",
      );
    console.log(item.name, sites(item).join(" "));
  }
  process.exit(0);
}
assert.ok(realpathSync(process.cwd()).startsWith("/tmp/"));
clean();
const scratch = mkdtempSync(join(tmpdir(), "vera-274-mutations-"));
function run(item, index, state) {
  const report = join(scratch, index + "-" + state + ".json");
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      item.test,
      "--maxWorkers=1",
      "-t",
      item.filter + "$",
      "--reporter=json",
      "--outputFile",
      report,
    ],
    { stdio: "inherit" },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const matching = parsed.testResults
    .flatMap((s) => s.assertionResults)
    .filter(
      (t) =>
        t.fullName.endsWith(item.filter) &&
        ["passed", "failed"].includes(t.status),
    );
  assert.equal(matching.length, 1, "Require exactly one targeted test");
  const test = matching[0];
  console.log(
    "Mutation evidence:",
    item.name,
    state,
    "exit=" + result.status,
    test.status,
  );
  if (state === "mutant") {
    const failure = test.failureMessages.join("\n");
    console.log(failure);
    assert.equal(result.status, 1);
    assert.equal(parsed.numFailedTests, 1);
    assert.equal(test.status, "failed");
    assert.match(failure, /^(?:AssertionError|Error): [^\n]*expected\b/im);
    assert.ok(
      sites(item).some((site) => failure.includes(site)),
      "Mutation must fail at the intended assertion: " + sites(item),
    );
  } else {
    assert.equal(result.status, 0);
    assert.equal(parsed.success, true);
    assert.equal(test.status, "passed");
  }
}
try {
  for (const [index, item] of cases.entries()) {
    run(item, index, "baseline");
    const original = readFileSync(item.file, "utf8");
    let mutant = original;
    for (const [before, after] of item.changes) {
      assert.equal(
        mutant.split(before).length,
        2,
        item.name + ": mutation anchor",
      );
      mutant = mutant.replace(before, after);
    }
    try {
      writeFileSync(item.file, mutant);
      run(item, index, "mutant");
    } finally {
      writeFileSync(item.file, original);
    }
    clean();
    run(item, index, "restored");
    clean();
  }
  console.log(
    "All nine #274 guard mutations failed at named assertions and passed restored.",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

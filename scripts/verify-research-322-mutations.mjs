// Opt-in synthetic regression checks in Conductor's disposable Linux checkout.
// Never run in a retained worktree. Restore each source byte-for-byte.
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
  assert.equal(result.stdout, "", "Require clean disposable checkout");
}

const workspace = "apps/web/src/audio-workspace.tsx";
const values = "apps/web/src/lifted/audio-selection-card-values.ts";
const cases = [
  {
    name: "writer-only draft mount",
    file: workspace,
    before: '{canWrite && (\n            <form className="audio-form"',
    after: '{true && (\n            <form className="audio-form"',
    browser: true,
    filter: "audio reader retains playback and saved selections",
    failure: /Selection name|Save selection|card-audio/,
  },
  {
    name: "selection receipt source identity",
    file: workspace,
    before:
      "        id,\n      );\n      if (signal.aborted) return;\n      key.current",
    after:
      "        undefined,\n      );\n      if (signal.aborted) return;\n      key.current",
    browser: true,
    filter: "audio rejects wrong-source receipt",
    failure: /Item does not belong to the selected project or source/,
  },
  {
    name: "invalid range in card",
    file: values,
    before: "range.startMs < range.endMs",
    after: "range.startMs <= range.endMs",
    filter: "reports invalid range",
    failure: /No valid range/,
  },
  {
    name: "explicit no role versus inherited role",
    file: values,
    before: 'input.role ?? input.sourceRole ?? ""',
    after: 'input.role || input.sourceRole || ""',
    filter: "distinguishes explicit no role",
    failure: /No role/,
  },
  {
    name: "invalid range suppresses stale card excerpt",
    file: values,
    before: "valid && input.excerpt?.trim()",
    after: "input.excerpt?.trim()",
    filter: "reports invalid range",
    failure: /Transcript ready/,
  },
  {
    name: "moved export range clears original excerpt",
    file: workspace,
    before: "selection.startMs <= excerpt.startMs &&",
    after: "true &&",
    browser: true,
    filter: "Speech excerpt follows the audio range after numeric edits",
    failure: /not\.toHaveProperty|content\.text/,
  },
];

requireClean();
const scratch = mkdtempSync(join(tmpdir(), "research-322-mutations-"));

function browserTests(suite) {
  return [
    ...(suite.specs ?? []).flatMap((spec) =>
      spec.tests.map((test) => ({
        name: spec.title,
        status: test.results.at(-1)?.status,
        failure: JSON.stringify(test.results.at(-1)?.errors ?? []),
      })),
    ),
    ...(suite.suites ?? []).flatMap(browserTests),
  ];
}

function run(item, index, mutant) {
  const report = join(
    scratch,
    index + (mutant ? "-mutant.json" : "-restored.json"),
  );
  const args = item.browser
    ? [
        "node_modules/@playwright/test/cli.js",
        "test",
        "tests/e2e/research-catalog.spec.ts",
        "--project=chromium",
        "--workers=1",
        "--output",
        join(scratch, "browser-artifacts"),
        "--grep",
        item.filter,
        "--reporter=json",
      ]
    : [
        "node_modules/vitest/vitest.mjs",
        "run",
        values.replace(".ts", ".test.ts"),
        "--maxWorkers=1",
        "-t",
        item.filter,
        "--reporter=json",
        "--outputFile",
        report,
      ];
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    env: { ...process.env, CI: "1", PLAYWRIGHT_JSON_OUTPUT_FILE: report },
  });
  console.log(
    item.name +
      (mutant ? " mutant" : " restored") +
      ": exit=" +
      result.status +
      " elapsedMs=" +
      (Date.now() - start),
  );
  assert.ok(!result.error && !result.signal && result.status !== null);
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const tests = item.browser
    ? parsed.suites.flatMap(browserTests)
    : parsed.testResults.flatMap((suite) =>
        suite.assertionResults.map((test) => ({
          name: test.fullName,
          status: test.status,
          failure: test.failureMessages.join("\n"),
        })),
      );
  const selected = tests.filter((test) =>
    ["passed", "failed", "timedOut"].includes(test.status),
  );
  assert.ok(selected.length > 0, "No matching executed tests");
  assert.ok(selected.every((test) => test.name.includes(item.filter)));
  const failed = selected.filter((test) => test.status !== "passed");
  if (mutant) {
    assert.equal(result.status, 1);
    assert.ok(failed.length > 0, "Mutant survived");
    for (const test of failed) {
      console.log(test.name + "\n" + test.failure);
      assert.equal(test.status, "failed");
      assert.match(test.failure, item.failure, "Unrelated mutation failure");
    }
  } else {
    assert.equal(result.status, 0);
    assert.equal(failed.length, 0);
  }
}

try {
  for (const [index, item] of cases.entries()) {
    const original = readFileSync(item.file, "utf8");
    assert.equal(original.split(item.before).length, 2, item.name);
    try {
      writeFileSync(item.file, original.replace(item.before, item.after));
      run(item, index, true);
    } finally {
      writeFileSync(item.file, original);
    }
    requireClean();
    run(item, index, false);
    requireClean();
  }
  console.log(
    "All six #322 mutants failed as expected; restored tests passed.",
  );
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

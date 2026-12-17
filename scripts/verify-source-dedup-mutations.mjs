// #479: exercise the actual API regression against deliberately broken
// predicates. Never edit a retained checkout or use a configured database.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertMutationCheckout, verifierEnv } from "./run-verifiers.mjs";

const sha = assertMutationCheckout(process.cwd(), process.env);
const env = verifierEnv();
const root = mkdtempSync(join(tmpdir(), "vera479-mutations-"));
const catalog = "packages/catalog/src/index.ts";
const original = readFileSync(catalog, "utf8");
const file = "apps/cloud-api/src/browser-auth/routes.test.ts";
const title =
  "mixed policy Chrome and named web intake share active transcription work (#479)";
// Vitest treats -t as a regular expression, not a literal test title.
const titlePattern = title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
const scope =
  "WHERE project_id = $1 AND kind = 'transcription'\n             AND state IN ('queued', 'claimed', 'processing', 'needs_user_action')\n             AND payload->>'catalogVideoId' = $2";
const cases = [
  {
    name: "original policy behavior",
    from: "$11::boolean\n                 AND payload->>'sourcePolicy'",
    to: "false AND $11::boolean\n                 AND payload->>'sourcePolicy'",
    marker: "chrome-first",
  },
  {
    name: "project scope removed",
    from: scope,
    to: scope.replace("project_id = $1", "$1::uuid IS NOT NULL"),
    marker: "cross-project job reuse",
  },
];

function run(label, marker) {
  const report = join(root, "result.json");
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      file,
      "-t",
      titlePattern,
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=" + report,
    ],
    { env, stdio: "inherit", timeout: 120_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  const json = JSON.parse(readFileSync(report, "utf8"));
  const matches = json.testResults
    .flatMap((suite) => suite.assertionResults ?? [])
    .filter((test) => test.title === title);
  assert.equal(matches.length, 1, label);
  if (marker) {
    assert.equal(result.status, 1, label);
    assert.equal(json.success, false, label);
    assert.equal(matches[0].status, "failed", label);
    assert.match(
      (matches[0].failureMessages ?? []).join("\n"),
      /AssertionError/,
      label,
    );
    assert.ok(
      (matches[0].failureMessages ?? []).join("\n").includes(marker),
      label + " did not fail at its intended assertion",
    );
    console.log("MUTATION REJECTED:", label, marker);
  } else {
    assert.equal(result.status, 0, label);
    assert.equal(json.success, true, label);
    assert.equal(matches[0].status, "passed", label);
    console.log("VERIFIED ASSERTION:", label, title);
  }
}

try {
  run("unmodified candidate");
  for (const { name, from, to, marker } of cases) {
    assert.equal(original.split(from).length, 2, name + " anchor");
    try {
      writeFileSync(catalog, original.replace(from, to));
      run(name, marker);
    } finally {
      writeFileSync(catalog, original);
    }
  }
  run("restored candidate");
} finally {
  writeFileSync(catalog, original);
  rmSync(root, { recursive: true, force: true });
  assertMutationCheckout(process.cwd(), process.env, sha);
}

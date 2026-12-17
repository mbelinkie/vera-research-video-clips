// #555: ticket-specific mutation proof for completed transcript reuse.
// Run only in a clean, detached, unprivileged managed Linux checkout.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertMutationCheckout, verifierEnv } from "./run-verifiers.mjs";

const sha = assertMutationCheckout(process.cwd(), process.env);
const env = verifierEnv();
const scratch = mkdtempSync(join(tmpdir(), "vera555-guards-"));
const catalog = "packages/catalog/src/index.ts";
const packageFile = "package.json";
const original = readFileSync(catalog, "utf8");
const originalPackage = readFileSync(packageFile, "utf8");
const titles = [
  "reuses the completed project transcript without a new Chrome job",
  "still queues explicit web force generation after a completed transcript",
  "does not reuse an active transcript from another project",
];
const predicate =
  '(options.sourcePolicy !== "force-generate" || isChromeIntake)';
const scope =
  "FROM project_videos\n         WHERE project_id = $1 AND video_id = $2";
const query = "SELECT active_transcript_version_id\n         " + scope;
const cases = [
  {
    label: "Chrome exemption removed (original predicate)",
    from: predicate,
    to: 'options.sourcePolicy !== "force-generate"',
    failed: titles[0],
    marker: "completed Chrome must not insert another transcription job",
  },
  {
    label: "explicit force bypassed",
    from: predicate,
    to: "true",
    failed: titles[1],
    marker: "explicit force must queue",
  },
  {
    label: "active pointer project scope removed",
    from: query,
    // Prefer the non-null row so a foreign pointer cannot be accidentally
    // hidden by unspecified SQL row order when the scope is broken.
    to:
      query.replace("project_id = $1", "$1::uuid IS NOT NULL") +
      " ORDER BY active_transcript_version_id NULLS LAST",
    failed: titles[2],
    marker: "foreign transcript must not be reused",
  },
];

function substitute(source, from, to) {
  assert.equal(source.split(from).length, 2, "unique mutation anchor: " + from);
  return source.replace(from, to);
}

function runCatalog(label, failed, marker) {
  const report = join(scratch, "catalog.json");
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "packages/catalog/src/index.test.ts",
      "--maxWorkers=1",
      "-t",
      "finished named batch Chrome intake",
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=" + report,
    ],
    { env, stdio: "inherit", timeout: 240_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null, label);
  assert.equal(result.status, failed ? 1 : 0, label);
  const json = JSON.parse(readFileSync(report, "utf8"));
  assert.equal(json.success, !failed, label);
  const results = json.testResults.flatMap(
    (suite) => suite.assertionResults ?? [],
  );
  const executed = results.filter((test) =>
    ["passed", "failed"].includes(test.status),
  );
  assert.equal(executed.length, titles.length, label);
  for (const title of titles) {
    const matches = executed.filter((test) => test.title === title);
    assert.equal(matches.length, 1, title);
    const test = matches[0];
    assert.equal(
      test.status,
      title === failed ? "failed" : "passed",
      label + ": " + title,
    );
    if (title === failed) {
      const message = (test.failureMessages ?? []).join("\n");
      assert.match(message, /AssertionError/, label);
      assert.ok(
        message.includes(marker),
        label + ": intended assertion not reached",
      );
    }
  }
  console.log(
    failed ? "MUTATION REJECTED:" : "VERIFIED ASSERTIONS:",
    label,
    marker ?? titles.join("; "),
  );
}

function runRegistration(mutated) {
  const title =
    "source dedup mutation verifier is registered and selectable only in the mutation group";
  const result = spawnSync(
    process.execPath,
    [
      "--test",
      "--test-reporter=tap",
      "--test-name-pattern=" + title,
      "scripts/source-dedup-verifiers.test.mjs",
    ],
    { env, encoding: "utf8", timeout: 30_000 },
  );
  process.stdout.write(result.stdout ?? "");
  process.stderr.write(result.stderr ?? "");
  assert.ifError(result.error);
  assert.equal(result.signal, null);
  assert.equal(result.status, mutated ? 1 : 0);
  const output = result.stdout;
  assert.ok(output.includes(title));
  assert.match(output, mutated ? /# fail 1\b/ : /# pass 1\b/);
  if (mutated) {
    assert.match(output, /ERR_ASSERTION/);
    assert.match(output, /undefined/);
    assert.match(output, /verify-source-dedup-mutations\.mjs/);
  }
  console.log(
    mutated
      ? "MUTATION REJECTED: registration reverted"
      : "VERIFIED ASSERTION: restored registration",
  );
}

try {
  for (const { label, from, to, failed, marker } of cases) {
    try {
      writeFileSync(catalog, substitute(original, from, to));
      runCatalog(label, failed, marker);
    } finally {
      writeFileSync(catalog, original);
    }
  }
  runCatalog("restored candidate");
  try {
    writeFileSync(
      packageFile,
      substitute(
        originalPackage,
        '"test:source-dedup:mutations":',
        '"verify:source-dedup-mutations":',
      ),
    );
    runRegistration(true);
  } finally {
    writeFileSync(packageFile, originalPackage);
  }
  runRegistration(false);
} finally {
  writeFileSync(catalog, original);
  writeFileSync(packageFile, originalPackage);
  rmSync(scratch, { recursive: true, force: true });
  assertMutationCheckout(process.cwd(), process.env, sha);
}

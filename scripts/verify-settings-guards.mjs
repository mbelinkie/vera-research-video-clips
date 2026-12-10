// Ticket #336: verification only. Never run mutations in a retained checkout.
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

const root = realpathSync(process.cwd());
assert.match(root, /^\/tmp\/vera-validation-managed-\d+\/run-[^/]+\/tree$/);
assert.notEqual(process.getuid?.(), 0);
assert.equal(process.platform, "linux");
const gitStatus = () => {
  const r = spawnSync("git", ["status", "--porcelain"], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
assert.equal(gitStatus(), "", "Require an unchanged disposable checkout");
const output = mkdtempSync(join(tmpdir(), "settings-guard-check-"));
const profile = "updates only the registered profile atomically";
const route = "round-trips the real local route";
const cases = [
  [
    "identity scope",
    "packages/catalog/src/index.ts",
    "WHERE id = $5 AND external_subject = $6\n         RETURNING id, external_subject, handle",
    "WHERE ($5::uuid IS NOT NULL AND $6::text IS NOT NULL)\n         RETURNING id, external_subject, handle",
    "packages/catalog/src/index.test.ts",
    profile,
  ],
  [
    "unique index",
    "packages/db-cloud/migrations/0027_identity_project_authority_foundation.sql",
    "CREATE UNIQUE INDEX users_normalized_handle_once",
    "CREATE INDEX users_normalized_handle_once",
    "packages/catalog/src/index.test.ts",
    profile,
  ],
  [
    "normalized handle",
    "packages/catalog/src/index.ts",
    "normalized_handle = COALESCE($2, normalized_handle)",
    "normalized_handle = normalized_handle",
    "packages/catalog/src/index.test.ts",
    profile,
  ],
  [
    "derived administrator",
    "apps/cloud-api/src/app.ts",
    'platformAdministrator: hasPlatformCapability(\n        actor,\n        "manage_language_services",\n      ),',
    "platformAdministrator: true,",
    "apps/cloud-api/src/app.test.ts",
    "edits only the signed-in profile",
    2,
  ],
  [
    "native confirmation boundary",
    "apps/local-agent/src/app.ts",
    "requireDesktopNativeAction(request, dependencies);\n        ClearWorkingFilesRequestSchema.parse(request.body);",
    "ClearWorkingFilesRequestSchema.parse(request.body);",
    "apps/local-agent/src/desktop-setup.test.ts",
    route,
  ],
  [
    "explicit confirmation",
    "apps/local-agent/src/app.ts",
    "ClearWorkingFilesRequestSchema.parse(request.body);",
    "void request.body;",
    "apps/local-agent/src/desktop-setup.test.ts",
    route,
  ],
  [
    "busy exclusion",
    "apps/local-agent/src/local-runtime.ts",
    "status.activeOperationCount > 0 ||",
    "false ||",
    "apps/local-agent/src/desktop-setup.test.ts",
    route,
  ],
  [
    "workspace GET tracking",
    "apps/local-agent/src/app.ts",
    'return route === "/api/projects/:projectId/videos/:videoId/transcript";',
    "return false;",
    "apps/local-agent/src/app.test.ts",
    "keeps native paths behind the separate main-process action secret",
  ],
  [
    "root identity",
    "apps/local-agent/src/working-files.ts",
    "directoryIdentity(stat) !== root.identity ||",
    "false ||",
    "apps/local-agent/src/desktop-setup.test.ts",
    "rejects replaced roots before invalidation",
  ],
  [
    "symlink accounting",
    "apps/local-agent/src/working-files.ts",
    "if (stat.isSymbolicLink()) continue;",
    "if (stat.isSymbolicLink()) { bytes += 1; continue; }",
    "apps/local-agent/src/desktop-setup.test.ts",
    "counts nested regular files only",
  ],
  [
    "cache invalidation",
    "packages/db-local/src/index.ts",
    'database.exec("DELETE FROM verified_transcript_cache;");',
    'database.exec("SELECT 1;");',
    "apps/local-agent/src/desktop-setup.test.ts",
    route,
  ],
  [
    "authorization cascade",
    "packages/db-local/migrations/0029_verified_transcript_cache_authorizations.sql",
    ") ON DELETE CASCADE",
    ")",
    "packages/db-local/src/index.test.ts",
    "stores only exact hashed volatile scopes and cascades with the cache row",
  ],
  [
    "skipped step projection",
    "apps/local-agent/src/desktop-setup.ts",
    '.filter((component) => component.state === "needs_action")',
    '.filter((component) => component.state !== "ready")',
    "apps/local-agent/src/desktop-setup.test.ts",
    "reports independent capacity",
  ],
];

let runId = 0;
function run(file, name, expected) {
  const reportPath = join(output, `report-${++runId}.json`);
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    file,
    "-t",
    name,
    "--reporter=json",
    "--outputFile=" + reportPath,
  ];
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    env: { ...process.env, CI: "1" },
  });
  console.log(
    JSON.stringify({
      command: [process.execPath, ...args],
      exit: result.status,
      elapsedMs: Date.now() - start,
    }),
  );
  if (result.stdout) console.log(result.stdout);
  if (result.stderr) console.log(result.stderr);
  assert.equal(result.status, expected, "Unexpected test command exit");
  const report = JSON.parse(readFileSync(reportPath, "utf8"));
  const assertions = report.testResults.flatMap((r) => r.assertionResults);
  const matched = assertions.filter((a) =>
    (a.fullName ?? a.title ?? "").includes(name),
  );
  assert.equal(matched.length, 1, "Require one exact targeted test");
  assert.equal(matched[0].status, expected === 0 ? "passed" : "failed");
  if (expected === 1) {
    const messages = matched[0].failureMessages ?? [];
    assert(messages.length > 0, "Require actual test failure");
    assert(
      !messages.some((m) =>
        /test timed out|timeout of \d+ms|failed to (?:load|resolve) (?:url|module)/i.test(
          m,
        ),
      ),
      "Timeout or module setup failure is not mutation evidence",
    );
    console.log(messages.join("\n"));
  }
}

try {
  for (const [label, file, before, after, test, name, count = 1] of cases) {
    const path = join(root, file);
    const original = readFileSync(path, "utf8");
    assert.equal(
      original.split(before).length - 1,
      count,
      "Mutation anchor changed: " + label,
    );
    console.log("BASELINE", label);
    run(test, name, 0);
    try {
      writeFileSync(path, original.replaceAll(before, after));
      console.log("MUTATION", label);
      run(test, name, 1);
    } finally {
      writeFileSync(path, original);
    }
    assert.equal(gitStatus(), "", "Restore tracked source after each mutation");
    console.log("RESTORED", label);
    run(test, name, 0);
  }
  console.log(
    "All settings guard mutation checks detected, restored and passed.",
  );
} finally {
  rmSync(output, { recursive: true, force: true });
  assert.equal(gitStatus(), "", "Tracked source must remain unchanged");
}

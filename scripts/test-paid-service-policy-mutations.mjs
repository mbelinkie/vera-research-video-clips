// Run only in Conductor's disposable, pinned Linux checkout. Revert each
// deliberately broken guard before the next mutation, even on test failure.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (
  process.platform !== "linux" ||
  !realpathSync(".").startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION
)
  throw new Error(
    "Mutation checks require a managed disposable Linux checkout",
  );
const gitStatus = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (gitStatus()) throw new Error("Mutation checks require a clean checkout");
const store = "packages/catalog/src/paid-service-store.ts";
const catalogIndex = "packages/catalog/src/index.ts";
const languageServices = "packages/catalog/src/language-services.ts";
const apiTests = "apps/cloud-api/src/language-services.test.ts";
const catalogTests = "packages/catalog/src/language-services.test.ts";
const migration =
  "packages/db-cloud/migrations/0070_project_paid_service_policies.sql";
const migrationTests = "packages/db-cloud/src/index.test.ts";
const policyTest =
  "reads defaults and independent policies, restricts edits, and refuses stale saves";
const authorityTests = "apps/cloud-api/src/paid-service-authority.test.ts";
const admissionTest =
  "rechecks policy, disclosure and estimate where authority is created";
const jobAuthorityTest =
  "gives a queued job only its own project's current authority";
const beginTest =
  "records durable provider attempts, cleanup, and priced usage";
const seedTest =
  "seeds paid service policies only for approved project Producers";
const workerTests = "apps/worker/src/pipeline.test.ts";
// Only assertion failures count; setup errors, timeouts, import failures and
// missing tests cannot be used as evidence of a sensitive regression test.
const isAssertionFailure = (message) =>
  /^AssertionError:/.test(message) ||
  /^Error: promise resolved [\s\S]* instead of rejecting\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  );
const cases = [
  [
    store,
    'requirePermission(role, "manage_project");',
    'requirePermission(role, "read");',
    apiTests,
    policyTest,
  ],
  [
    store,
    "expectedVersion === 0",
    "expectedVersion <= 1",
    apiTests,
    policyTest,
  ],
  [store, "AND version=$6", "AND version >= $6", apiTests, policyTest],
  [
    store,
    "rows.rows.find((candidate) => candidate.service === service)",
    'rows.rows.find((candidate) => candidate.service === "transcription")',
    apiTests,
    policyTest,
  ],
  [
    catalogIndex,
    "await requirePaidServiceAllowed(\n              tx,",
    "await (async (...ignored) => void ignored)(\n              tx,",
    authorityTests,
    admissionTest,
  ],
  [
    languageServices,
    "provider.disclosure.version !== consent.disclosureVersion",
    "provider.disclosure.version < 0",
    authorityTests,
    admissionTest,
  ],
  [
    languageServices,
    "launch_grant.service = $3 AND launch_grant.project_id = $5",
    "launch_grant.service = $3 AND $5::uuid IS NOT NULL",
    authorityTests,
    jobAuthorityTest,
  ],
  [
    "packages/catalog/src/paid-service-policy.ts",
    'if (decision !== "allowed") throw new PaidServiceNotAllowedError(decision);',
    "/* mutation: denial omitted */",
    catalogTests,
    beginTest,
  ],
  [
    languageServices,
    "operation.project_id === input.projectId",
    "operation.project_id !== null",
    catalogTests,
    beginTest,
  ],
  [
    "apps/worker/src/pipeline.ts",
    'if (code === "paid_service_not_allowed" || code === "paid_estimate_rose")',
    'if (code === "different_error" || code === "paid_estimate_rose")',
    workerTests,
    "cloud translation failure: 'policy', 'available'",
  ],
  [
    migration,
    "pm.role IN ('owner', 'administrator')",
    "pm.role IS NOT NULL",
    migrationTests,
    seedTest,
  ],
  [
    migration,
    "access.state = 'approved'",
    "access.state IS NOT NULL",
    migrationTests,
    seedTest,
  ],
];
const root = mkdtempSync(join(tmpdir(), "vera332-mutations-"));
try {
  for (const [path, before, after, suite, name] of cases) {
    const original = readFileSync(path, "utf8");
    if (original.split(before).length !== 2)
      throw new Error("Mutation anchor changed: " + path + " " + before);
    const report = join(root, "report.json");
    try {
      writeFileSync(path, original.replace(before, after));
      const result = spawnSync(
        process.execPath,
        [
          "node_modules/vitest/vitest.mjs",
          "run",
          "--maxWorkers=1",
          suite,
          "-t",
          name,
          "--reporter=json",
          "--outputFile=" + report,
        ],
        { stdio: "inherit" },
      );
      if (result.error) throw result.error;
      const json = JSON.parse(readFileSync(report, "utf8"));
      const assertions = json.testResults.flatMap(
        (file) => file.assertionResults ?? [],
      );
      const rejected = assertions.some(
        (test) =>
          test.status === "failed" &&
          test.fullName.includes(name) &&
          test.failureMessages.some(isAssertionFailure),
      );
      if (result.status !== 1 || !rejected)
        throw new Error(
          "Guard mutation not rejected by expected assertion: " + name,
        );
      console.log("REJECTED: " + path + " / " + name);
    } finally {
      writeFileSync(path, original);
      rmSync(report, { force: true });
    }
  }
} finally {
  rmSync(root, { recursive: true, force: true });
}
if (gitStatus()) throw new Error("Mutation restoration left a dirty checkout");
console.log(
  "All guard mutations rejected and restored; rerunning restored suites",
);
const restored = spawnSync(
  process.execPath,
  [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    ...new Set(cases.map((entry) => entry[3])),
    "-t",
    [...new Set(cases.map((entry) => entry[4]))].join("|"),
  ],
  { stdio: "inherit" },
);
if (restored.error) throw restored.error;
if (restored.status !== 0 || gitStatus())
  throw new Error("Restored target tests failed or checkout is dirty");
console.log("Restored target tests passed");

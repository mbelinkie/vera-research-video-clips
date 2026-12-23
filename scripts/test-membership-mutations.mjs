// Regression sensitivity checks for #307. Never run in a retained worktree,
// deployed environment, or against a configured PostgreSQL database.
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(".");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !root.startsWith("/tmp/") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain") ||
  !existsSync("node_modules/vitest/vitest.mjs")
)
  throw new Error("Require a clean managed disposable Linux checkout");

const catalog = "packages/catalog/src/index.ts";
const app = "apps/cloud-api/src/app.ts";
const admission = "apps/web/src/membership-admission.ts";
const migration =
  "packages/db-cloud/migrations/0091_membership_open_join_block.sql";
// The last definition of the trigger that numbers every membership.
const allocator =
  "packages/db-cloud/migrations/0094_authority_journal_permits.sql";
const ct = "packages/catalog/src/index.test.ts";
const api = "apps/cloud-api/src/app.test.ts";
const bff = "apps/cloud-api/src/browser-auth/routes.test.ts";
const at = "apps/web/src/membership-admission.test.ts";
const capture = "apps/web/src/capture-expiry-draft.ts";
const captureTest = "apps/web/src/capture-expiry-draft.test.ts";
const mt = "packages/db-cloud/src/membership-open-join-migration.test.ts";
const conflict =
  "307 returns a scoped stale member conflict on both role-change routes";
const block =
  "307 blocks removed open-join members and stale invitations until fresh acceptance";
const privacy =
  "307 refuses unavailable verified emails uniformly before conversion or receipt";
const limiter =
  "limits pending email invitations to Producers and available registered verified addresses";
const draft =
  "307 retains only the exact scoped admission, not the role version";
const name =
  "307 rejects a blank direct registration and persists a trimmed name";
const upgrade =
  "307 forward migration blocks inactive floors and retires only their pending invitations";
const cases = [
  [
    "direct stale role precondition",
    catalog,
    "private async requireMemberPrecondition(",
    "private async mutateMember(",
    "if (Number(member.version) !== expectedVersion)",
    "if (false)",
    api,
    conflict,
  ],
  [
    "governance stale role precedence",
    catalog,
    "async updateProjectGovernance(",
    "async getOwnMembership(",
    'if (action.type === "set_member_role")',
    'if (false && action.type === "set_member_role")',
    api,
    conflict,
  ],
  [
    "discovery exclusion",
    catalog,
    "async discoverOpenProjects(",
    "async createProjectInvitation(",
    "AND r.open_join_blocked",
    "AND false",
    ct,
    block,
  ],
  [
    "direct join block",
    catalog,
    "async joinOpenProject(",
    "async updateProjectGovernance(",
    "if (floor.rows[0]?.open_join_blocked)",
    "if (false)",
    ct,
    block,
  ],
  [
    "retired join replay",
    catalog,
    "async joinOpenProject(",
    "async updateProjectGovernance(",
    "actorRole === undefined || floor.rows[0]",
    "actorRole === undefined",
    ct,
    block,
  ],
  [
    "fresh accept clears block",
    catalog,
    "async decideProjectInvitation(",
    "async joinOpenProject(",
    "SET open_join_blocked = false",
    "SET open_join_blocked = true",
    ct,
    block,
  ],
  [
    "pending invite invalidation",
    catalog,
    "private async revokeMemberRow(",
    "async transferOwnership(",
    "AND state = 'pending'",
    "AND state = 'rejected'",
    ct,
    block,
  ],
  [
    // A returning member restarts at 1 instead of passing the removal floor.
    "version floor",
    allocator,
    "CREATE OR REPLACE FUNCTION public.allocate_authoring_membership_generation()",
    "CREATE FUNCTION public.record_authority_receipt()",
    "NEW.version := stamp;",
    "NEW.version := CASE WHEN TG_OP='INSERT' AND EXISTS (SELECT 1 FROM public.revoked_project_member_versions WHERE project_id=NEW.project_id AND user_id=NEW.user_id) THEN 1 ELSE stamp END;",
    ct,
    block,
  ],
  [
    "draft epoch",
    admission,
    "",
    "",
    "previous.admissionEpoch === current.admissionEpoch",
    "true",
    at,
    draft,
  ],
  [
    "Capture draft admission epoch",
    capture,
    "  admit(",
    "  take(",
    "pending.admissionEpoch !== admissionEpoch",
    "false",
    captureTest,
    "#307 refuses a new admission even when account, project and publication are identical",
  ],
  [
    "Capture draft consumption epoch",
    capture,
    "  take(",
    "",
    "pending.admissionEpoch === admissionEpoch",
    "true",
    captureTest,
    "#307 refuses a new admission even when account, project and publication are identical",
  ],
  [
    "Capture draft unavailable quarantine",
    capture,
    "  quarantine(",
    "  acceptAccount(",
    "delete this.pending.admittedGeneration",
    "this.pending.admittedGeneration = generation",
    captureTest,
    "#307 quarantines unavailable reads and restores only after verification of the same epoch",
  ],
  [
    "ambiguous account privacy",
    catalog,
    "async createProjectInvitationByEmail(",
    "private async createPendingInvitation(",
    "rows.length !== 1",
    "rows.length === 0",
    ct,
    privacy,
  ],
  [
    "stale account privacy",
    catalog,
    "async createProjectInvitationByEmail(",
    "private async createPendingInvitation(",
    " || !rows[0]?.fresh",
    "",
    ct,
    privacy,
  ],
  [
    "rate limit",
    app,
    "const takeMemberGrantAttempt",
    "app.post(",
    "recent.length >= 10",
    "recent.length >= 100",
    bff,
    limiter,
  ],
  [
    "name validation",
    catalog,
    "async registerUser(",
    "async ",
    "RegisterUserRequestSchema.shape.displayName.parse(displayName)",
    'displayName.trim() || "Fallback"',
    ct,
    name,
  ],
  [
    "historical removal migration",
    migration,
    "",
    "",
    "AND r.open_join_blocked",
    "AND NOT r.open_join_blocked",
    mt,
    upgrade,
  ],
];

const temp = mkdtempSync(join(tmpdir(), "vera307-mutations-"));
const report = join(temp, "report.json");
function run(suite, title) {
  rmSync(report, { force: true });
  const args = [
    "node_modules/vitest/vitest.mjs",
    "run",
    "--maxWorkers=1",
    suite,
    "-t",
    title,
    "--reporter=json",
    "--outputFile=" + report,
  ];
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    stdio: "inherit",
    timeout: 180_000,
    env: Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => !key.startsWith("VERA49_TEST_PG_"),
      ),
    ),
  });
  if (result.error || result.signal || !existsSync(report))
    throw new Error("Missing terminal regression result: " + title);
  const tests = JSON.parse(readFileSync(report, "utf8"))
    .testResults.flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(title));
  if (tests.length !== 1)
    throw new Error("Expected exactly one test: " + title);
  console.log("EXIT", result.status, "elapsedMs", Date.now() - start, title);
  return { exit: result.status, test: tests[0] };
}
function mutate(original, start, end, before, after) {
  const left = start ? original.indexOf(start) : 0;
  const right = end
    ? original.indexOf(end, left + start.length)
    : original.length;
  if (left < 0 || right < 0) throw new Error("Missing mutation scope");
  const section = original.slice(left, right);
  if (section.split(before).length !== 2)
    throw new Error("Mutation anchor is missing or ambiguous: " + before);
  return (
    original.slice(0, left) +
    section.replace(before, after) +
    original.slice(right)
  );
}
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  const suites = new Map(cases.map((entry) => [entry[7], entry[6]]));
  for (const [title, suite] of suites) {
    const result = run(suite, title);
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Baseline did not pass: " + title);
  }
  for (const [name, file, start, end, before, after, suite, title] of cases) {
    const original = readFileSync(file, "utf8");
    try {
      writeFileSync(file, mutate(original, start, end, before, after));
      const result = run(suite, title);
      if (
        result.exit !== 1 ||
        result.test.status !== "failed" ||
        !result.test.failureMessages.some((message) =>
          /^(AssertionError:|Error: expected [\s\S]*to (match|equal|be)|Error: promise resolved[\s\S]*instead of rejecting|Error: promise rejected[\s\S]*instead of resolving)/.test(
            message,
          ),
        )
      )
        throw new Error("No expected assertion rejected mutation: " + name);
      console.log("REJECTED", name, result.test.failureMessages[0]);
    } finally {
      writeFileSync(file, original);
    }
  }
  for (const [title, suite] of suites) {
    const result = run(suite, title);
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Restored baseline did not pass: " + title);
  }
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout was not restored");
} finally {
  rmSync(temp, { recursive: true, force: true });
}

// Regression sensitivity checks for #331. Never run in a retained worktree,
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
const library = "packages/catalog/src/library-queries.ts";
const migration =
  "packages/db-cloud/migrations/0079_project_keyword_settings.sql";
const selection =
  "packages/db-cloud/migrations/0098_current_keyword_scan_projection.sql";
const catalogTests = "packages/catalog/src/index.test.ts";
const migrationTests = "packages/db-cloud/src/index.test.ts";
const create =
  "creates Producer keywords with normalized aliases, scoped replay and atomic conflicts";
const items =
  "uses per-item keyword versions and preserves ownership across maintenance and review";
const latest =
  "projects keyword counts from only the latest completed scan per source";
const rescan =
  "rescans every missing exact keyword scan beyond 500 without touching other jobs";
const upgrade =
  "adds latest scan projection and preserves legacy phrase owners on upgrade";

const details =
  "saves keyword details atomically with scoped snapshots and replay";
const detailsScope = [
  "async updateProjectKeywordDetails(",
  "async updateProjectKeywordAlias(",
];
const cases = [
  [
    "details permission",
    catalog,
    ...detailsScope,
    'requirePermission(membership.rows[0]?.role, "manage_project");',
    'requirePermission(membership.rows[0]?.role, "read");',
    catalogTests,
    details,
  ],
  [
    "details keyword version",
    catalog,
    ...detailsScope,
    "Number(keyword.version) !== command.expectedKeywordVersion",
    "false",
    catalogTests,
    details,
  ],
  [
    "details alias membership",
    catalog,
    ...detailsScope,
    "existing.length !== byId.size",
    "false",
    catalogTests,
    details,
  ],
  [
    "details alias version and scope",
    catalog,
    ...detailsScope,
    "Number(byId.get(alias.id)?.version) !==",
    "Number(alias.expectedAliasVersion) !==",
    catalogTests,
    details,
  ],
  [
    "details owner before writes",
    catalog,
    ...detailsScope,
    "if (owner) throw new CatalogPhraseOwnedError(owner);\n          }",
    "if (owner && false) throw new CatalogPhraseOwnedError(owner);\n          }",
    catalogTests,
    details,
  ],
  [
    "details active project",
    catalog,
    ...detailsScope,
    "requireActiveState(project.rows[0]);",
    "void project.rows[0];",
    catalogTests,
    details,
  ],
  [
    "details receipt required",
    catalog,
    ...detailsScope,
    "await this.recordProjectKeywordCommand(",
    "if (false) await this.recordProjectKeywordCommand(",
    catalogTests,
    details,
  ],
  [
    "details replay",
    catalog,
    ...detailsScope,
    "if (replay) return UpdateProjectKeywordResponseSchema.parse(replay);",
    "if (false && replay) return UpdateProjectKeywordResponseSchema.parse(replay);",
    catalogTests,
    details,
  ],

  [
    "create permission",
    catalog,
    "async createProjectKeyword(",
    "async rescanProjectKeywords(",
    'requirePermission(membership.rows[0]?.role, "manage_project");',
    'requirePermission(membership.rows[0]?.role, "read");',
    catalogTests,
    create,
  ],
  [
    "rescan permission",
    catalog,
    "async rescanProjectKeywords(",
    "async suggestProjectKeyword(",
    'requirePermission(membership.rows[0]?.role, "manage_project");',
    'requirePermission(membership.rows[0]?.role, "read");',
    catalogTests,
    create,
  ],
  [
    "receipt project scope",
    catalog,
    "private async loadProjectKeywordCommandReplay(",
    "private async recordProjectKeywordCommand(",
    "project_id = $1 AND actor_id = $2",
    "$1::uuid IS NOT NULL AND actor_id = $2",
    catalogTests,
    create,
  ],
  [
    "receipt actor scope",
    catalog,
    "private async loadProjectKeywordCommandReplay(",
    "private async recordProjectKeywordCommand(",
    "project_id = $1 AND actor_id = $2",
    "project_id = $1 AND $2::uuid IS NOT NULL",
    catalogTests,
    create,
  ],
  [
    "receipt fingerprint",
    catalog,
    "private async loadProjectKeywordCommandReplay(",
    "private async recordProjectKeywordCommand(",
    "String(replay.rows[0].request_sha256) !== requestSha256",
    "false",
    catalogTests,
    create,
  ],
  [
    "catalog owner check",
    catalog,
    "async createProjectKeyword(",
    "async rescanProjectKeywords(",
    "if (owner) throw new CatalogPhraseOwnedError(owner);\n        }\n        const keywordId",
    "if (owner && false) throw new CatalogPhraseOwnedError(owner);\n        }\n        const keywordId",
    catalogTests,
    create,
  ],
  [
    "database owner guard",
    migration,
    "",
    "",
    "AND a.keyword_id <> NEW.keyword_id",
    "AND a.keyword_id = NEW.keyword_id",
    migrationTests,
    upgrade,
  ],
  [
    "keyword version",
    catalog,
    "async updateProjectKeyword(",
    "async updateProjectKeywordDetails(",
    "Number(keyword.version) !== command.expectedKeywordVersion",
    "false",
    catalogTests,
    items,
  ],
  [
    "alias version",
    catalog,
    "async updateProjectKeywordAlias(",
    "private async",
    "Number(alias.version) !== command.expectedAliasVersion",
    "false",
    catalogTests,
    items,
  ],
  [
    "locked keyword set version",
    catalog,
    "async updateProjectKeyword(",
    "async updateProjectKeywordDetails(",
    "Number(project.rows[0].keyword_set_version) + 1",
    "command.expectedKeywordSetVersion + 1",
    catalogTests,
    items,
  ],
  [
    "locked alias set version",
    catalog,
    "async updateProjectKeywordAlias(",
    "private async",
    "Number(project.rows[0].keyword_set_version) + 1",
    "command.expectedKeywordSetVersion + 1",
    catalogTests,
    items,
  ],
  [
    "latest completed predicate",
    selection,
    "",
    "",
    "s.state = 'completed'",
    "s.state IN ('completed', 'queued', 'failed')",
    catalogTests,
    latest,
  ],
  [
    "latest tie order",
    selection,
    "",
    "",
    "s.completed_at DESC, s.id DESC",
    "s.completed_at DESC, s.id ASC",
    catalogTests,
    latest,
  ],
  [
    "active transcript identity",
    selection,
    "",
    "",
    "s.transcript_version_id = pv.active_transcript_version_id",
    "true",
    catalogTests,
    latest,
  ],
  [
    "active keyword set identity",
    selection,
    "",
    "",
    "s.keyword_set_version = p.keyword_set_version",
    "true",
    catalogTests,
    latest,
  ],
  [
    "active scanner identity",
    selection,
    "",
    "",
    "s.scanner_schema_version = requested_scanner_schema_version",
    "true",
    catalogTests,
    latest,
  ],
  [
    "filter positive count",
    library,
    "",
    "",
    "(counts.entry->>'occurrenceCount')::bigint > 0",
    "(counts.entry->>'occurrenceCount')::bigint >= 0",
    catalogTests,
    latest,
  ],
  [
    "scan selection project scope",
    selection,
    "",
    "",
    "s.project_id = requested_project_id",
    "s.project_id IS NOT NULL",
    catalogTests,
    latest,
  ],
  [
    "rescan set identity",
    catalog,
    "async rescanProjectKeywords(",
    "async suggestProjectKeyword(",
    "p.keyword_set_version, $2, 'queued'",
    "p.keyword_set_version - 1, $2, 'queued'",
    catalogTests,
    rescan,
  ],
  [
    "rescan scanner identity",
    catalog,
    "async rescanProjectKeywords(",
    "async suggestProjectKeyword(",
    "p.keyword_set_version, $2, 'queued'",
    "p.keyword_set_version, ($2::integer + 1), 'queued'",
    catalogTests,
    rescan,
  ],
];

const temp = mkdtempSync(join(tmpdir(), "vera331-mutations-"));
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
        ([key]) => !key.startsWith("VERA50_TEST_PG_"),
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

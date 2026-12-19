// Only for a disposable managed Linux checkout; never change the retained branch.
// Each mutation is restored before another test starts, including on failure.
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
  !realpathSync(".").startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION ||
  process.getuid?.() === 0
)
  throw Error("Use Conductor's unprivileged disposable managed checkout.");
const status = () =>
  execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" });
if (status()) throw Error("Mutation checks require a clean checkout");
const storage = "packages/catalog/src/library-pages.ts";
const evidence = "packages/catalog/src/page-evidence.ts";
const catalog = "packages/catalog/src/page-library.test.ts";
const region = "packages/catalog/src/page-evidence.test.ts";
const http = "apps/cloud-api/src/page-library.test.ts";
const contract = "packages/contracts/src/page-library.test.ts";
const tests = {
  catalog: "persists exact revisions",
  region: "refuses two valid same-raster confirmations",
  http: "authorizes Page commands",
  contract: "creates an empty Page",
};
const legacyCases = [
  [
    "source identity",
    storage,
    "SELECT * FROM library_page_captures WHERE project_id=$1 AND source_id=$2 AND capture_id=$3",
    "SELECT * FROM library_page_captures WHERE project_id=$1 AND $2::uuid IS NOT NULL AND capture_id=$3",
    catalog,
    tests.catalog,
  ],
  [
    "raster height",
    storage,
    "a.height === b.height",
    "true",
    catalog,
    tests.catalog,
  ],
  [
    "raster bytes",
    storage,
    '"sha256:" + digest(object.bytes) !== capture.rasterDigest',
    "false",
    catalog,
    tests.catalog,
  ],
  [
    "destination association",
    evidence,
    "dest.evidenceId !== bound.destinationConfirmationId ||",
    "",
    region,
    tests.region,
  ],
  [
    "old association",
    evidence,
    "old.evidenceId !== bound.oldConfirmationId ||",
    "",
    region,
    tests.region,
  ],
  [
    "evidence scope",
    evidence,
    "!isDeepStrictEqual(bound.scope, scope) ||",
    "",
    region,
    tests.region,
  ],
  [
    "writer role",
    "packages/catalog/src/project-library.ts",
    'requirePermission(role, "write");',
    'requirePermission(role, "read");',
    http,
    tests.http,
  ],
  [
    "contract head hash",
    "packages/contracts/src/page-revision.ts",
    'if (expected.revision !== base.revision || expected.revisionHash !== base.revisionHash) return refuse(history, "stale_head");',
    'if (expected.revision !== base.revision) return refuse(history, "stale_head");',
    contract,
    tests.contract,
  ],
  [
    "database head CAS",
    storage,
    "AND revision=$3 AND revision_hash=$4 RETURNING page_id",
    "AND revision=$3 AND $4::text IS NOT NULL RETURNING page_id",
    catalog,
    tests.catalog,
  ],
  [
    "one Page per source",
    "packages/db-cloud/migrations/0077_library_pages.sql",
    "CREATE UNIQUE INDEX library_one_page_per_source",
    "CREATE INDEX library_one_page_per_source",
    catalog,
    tests.catalog,
  ],
  [
    "old remap proposal linkage",
    "packages/contracts/src/page-revision.ts",
    "proposal.oldConfirmationId === oldId &&",
    "",
    contract,
    "consumes upstream histories",
  ],
  [
    "transaction rollback",
    "packages/catalog/src/project-library.ts",
    "if (db.withTransaction) return db.withTransaction(() => work(db));",
    "if (db.withTransaction) return work(db);",
    catalog,
    tests.catalog,
  ],
];
const pending = "packages/catalog/src/library-pages.test.ts";
const pendingRefusals =
  "refuses wrong head number/hash, source version, capture identity and role without mutating pending state";
const pendingReplacement =
  "keeps current regions and exact history while attaching, replacing and discarding a pending capture";
const pendingCases = [
  [
    "pending writer role",
    "packages/catalog/src/project-library.ts",
    'requirePermission(role, "write");',
    'requirePermission(role, "read");',
    pending,
    pendingRefusals,
  ],
  [
    "pending head number",
    storage,
    "base.revision !== expected.revision ||",
    "false ||",
    pending,
    pendingRefusals,
  ],
  [
    "pending head hash",
    storage,
    "base.revisionHash !== expected.revisionHash",
    "false",
    pending,
    pendingRefusals,
  ],
  [
    "pending discard ID",
    storage,
    `    if (pending.capture_id !== request.captureId)
      conflict("Pending Page capture changed.");
    const removed = await tx.query(
      \`DELETE FROM library_page_pending_captures
        WHERE project_id=$1 AND page_id=$2 AND capture_id=$3 RETURNING capture_id\`,
      [projectId, pageId, request.captureId],`,
    `    const removed = await tx.query(
      \`DELETE FROM library_page_pending_captures
        WHERE project_id=$1 AND page_id=$2 AND capture_id=$3 RETURNING capture_id\`,
      [projectId, pageId, pending.capture_id],`,
    pending,
    pendingReplacement,
  ],
  [
    "pending source identity",
    storage,
    "SELECT * FROM library_page_captures WHERE project_id=$1 AND source_id=$2 AND capture_id=$3",
    "SELECT * FROM library_page_captures WHERE project_id=$1 AND $2::uuid IS NOT NULL AND capture_id=$3",
    pending,
    pendingRefusals,
  ],
  [
    "pending missing pinned object",
    storage,
    `    request.capture,
    request.expectedSourceVersion,
  );
  await tx.query(
    \`INSERT INTO library_page_pending_captures`,
    `    request.capture,
    request.expectedSourceVersion,
  ).catch((error) => {
    if (error.message !== "Pinned Page raster unavailable.") throw error;
  });
  await tx.query(
    \`INSERT INTO library_page_pending_captures`,
    pending,
    pendingRefusals,
  ],
  [
    "pending one-row replacement",
    storage,
    `ON CONFLICT (project_id,page_id) DO UPDATE SET
        capture_id=EXCLUDED.capture_id,base_revision=EXCLUDED.base_revision,base_hash=EXCLUDED.base_hash`,
    "ON CONFLICT (project_id,page_id) DO NOTHING",
    pending,
    pendingReplacement,
  ],
];
const reviewRoutes = "apps/cloud-api/src/page-routes.test.ts";
const ownRead =
  "reads only the caller's current review and its exact retained raster";
const staleRead =
  "hides stale source reviews and fails closed on corrupt stored review identity or raster";
const browserData = "apps/web/src/page-workspace-data.ts";
const browserTests = "apps/web/src/page-workspace-data.test.ts";
const browserScope =
  "rejects foreign, stale, lossy, duplicate and unsupported review receipts";
const browserSave =
  "writes an exact save payload and rejects incorrect receipt or incomplete decisions";
const prepareCapture =
  "rejects mismatched prepared capture and source version receipts";
const prepareScope = "rejects stale, malformed or lossy bare prepare receipts";
const reviewCases = [
  [
    "review current head predicates",
    storage,
    `AND h.revision=r.base_revision AND h.revision_hash=r.base_hash
     JOIN library_items i ON i.project_id=r.project_id AND i.id=r.page_id
     JOIN library_sources s ON s.project_id=i.project_id AND s.id=i.source_id
     WHERE r.project_id=$1 AND r.page_id=$2 AND r.actor_id=$3
       AND r.base_revision=$4 AND r.base_hash=$5`,
    `JOIN library_items i ON i.project_id=r.project_id AND i.id=r.page_id
     JOIN library_sources s ON s.project_id=i.project_id AND s.id=i.source_id
     WHERE r.project_id=$1 AND r.page_id=$2 AND r.actor_id=$3
       AND $4::integer IS NOT NULL AND $5::text IS NOT NULL`,
    reviewRoutes,
    "returns null after sole review cancellation and after a head-only edit without consuming stale reviews",
  ],
  ...[
    [
      "source version",
      "own.expectedSourceVersion !== command.data.expectedSourceVersion ||",
    ],
    ["capture ID", "actual.captureId !== expected.captureId ||"],
    ["capture digest", "actual.rasterDigest !== expected.rasterDigest ||"],
    ["capture width", "actual.width !== expected.width ||"],
    ["capture height", "actual.height !== expected.height"],
  ].map(([label, predicate]) => [
    "browser prepare " + label,
    browserData,
    predicate,
    predicate.endsWith("||") ? "" : "false",
    browserTests,
    prepareCapture,
  ]),
  [
    "browser prepare Page and region binding",
    browserData,
    "!reviewMatchesPage(own, saved.data) ||",
    "",
    browserTests,
    prepareScope,
  ],
  [
    "browser prepare bare scope",
    browserData,
    `  pageId: true,
}).strict();`,
    `  pageId: true,
}).strip();`,
    browserTests,
    prepareScope,
  ],
  [
    "browser review source",
    browserData,
    "own.sourceId === page.sourceId &&",
    "",
    browserTests,
    browserScope,
  ],
  [
    "browser review base number",
    browserData,
    "own.review.baseHead.revision === page.head.revision &&",
    "",
    browserTests,
    prepareScope,
  ],
  [
    "browser review base hash",
    browserData,
    "own.review.baseHead.revisionHash === page.head.revisionHash &&",
    "",
    browserTests,
    prepareScope,
  ],
  [
    "review actor scope",
    storage,
    "AND r.actor_id=$3",
    "AND $3::uuid IS NOT NULL",
    reviewRoutes,
    ownRead,
  ],
  [
    "review project authorization",
    "packages/catalog/src/project-library.ts",
    "    await this.authorizeRead(actor, projectId);\n    return getOwnPageReview(this.db, projectId, pageId, actor.userId);",
    "    return getOwnPageReview(this.db, projectId, pageId, actor.userId);",
    reviewRoutes,
    ownRead,
  ],
  [
    "review project history scope",
    storage,
    "WHERE h.project_id=$1 AND h.page_id=$2 ORDER BY r.revision",
    "WHERE $1::uuid IS NOT NULL AND h.page_id=$2 ORDER BY r.revision",
    reviewRoutes,
    ownRead,
  ],
  [
    "review exact raster ID",
    storage,
    "AND ($7::uuid IS NULL OR r.review_id=$7)",
    "AND ($7::uuid IS NULL OR $7::uuid IS NOT NULL)",
    reviewRoutes,
    ownRead,
  ],
  [
    "review current source version",
    storage,
    "AND s.version=r.source_version AND s.kind='web_page'",
    "AND s.kind='web_page'",
    pending,
    staleRead,
  ],
  [
    "review stored base hash",
    storage,
    "head.data.revisionHash !== base.revisionHash ||",
    "",
    pending,
    staleRead,
  ],
  [
    "browser review project",
    browserData,
    "own.projectId === page.projectId &&",
    "",
    browserTests,
    browserScope,
  ],
  [
    "browser review Page",
    browserData,
    "own.pageId === page.id &&",
    "",
    browserTests,
    browserScope,
  ],
  [
    "browser redraw extent",
    browserData,
    "box.x <= capture.width - box.width &&",
    "",
    browserTests,
    browserSave,
  ],
  [
    "browser complete decisions",
    browserData,
    "!completeReviewDecisions(receipt, decisions) ||",
    "",
    browserTests,
    browserSave,
  ],
  [
    "browser confirmation digest",
    browserData,
    "canonicalReviewJson({ review: body, decisions: sorted })",
    "canonicalReviewJson({ review: body, decisions: [] })",
    browserTests,
    "matches pinned canonical digest including outcome order and decision sorting",
  ],
  [
    "browser saved capture dimensions",
    browserData,
    "capture.width !== expected.width ||",
    "",
    browserTests,
    browserSave,
  ],
  [
    "browser confirmed redraw progress",
    "apps/web/src/page-review-decisions.ts",
    "if (!validReviewDecision(own, decision)) return decisions;",
    "",
    "apps/web/src/page-review-decisions.test.ts",
    "counts only confirmed geometry and allows changing a decision",
  ],
];
const pendingOnly = process.argv.includes("--pending-only");
const reviewOnly = process.argv.includes("--review-only");
const cases = pendingOnly
  ? pendingCases
  : reviewOnly
    ? reviewCases
    : [...legacyCases, ...pendingCases, ...reviewCases];
const scratch = mkdtempSync(join(tmpdir(), "vera245-mutations-"));
const report = join(scratch, "report.json");
const run = (suites, name) => {
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      ...suites,
      ...(name ? ["-t", name] : []),
      "--reporter=json",
      "--outputFile=" + report,
    ],
    { stdio: "inherit" },
  );
  if (result.error) throw result.error;
  const json = JSON.parse(readFileSync(report, "utf8"));
  return { code: result.status, json };
};
const assertions = (json) =>
  json.testResults.flatMap((file) => file.assertionResults ?? []);
// Vitest's rejects wrapper emits Error (not AssertionError) both for a
// resolved promise and for a rejection with the wrong error class. Require
// the explicit matcher diagnostic AND the rejects-wrapper stack frame.
const isAssertionFailure = (message) =>
  /^AssertionError:/.test(message) ||
  /^Error: promise resolved [\s\S]* instead of rejecting\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  ) ||
  /^Error: expected error: [^\n]+ to be an instance of [A-Za-z_$][\w$]*\n\s+at [^\n]*__VITEST_REJECTS__/.test(
    message,
  );
try {
  const suites = [...new Set(cases.map((entry) => entry[4]))];
  if (run(suites).code !== 0) throw Error("Baseline acceptance failed");
  for (const [label, file, before, after, suite, name] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw Error("Mutation anchor drift: " + label);
    try {
      writeFileSync(file, original.replace(before, after));
      const { code, json } = run([suite], name);
      const killed = assertions(json).some(
        (test) =>
          test.status === "failed" &&
          test.fullName.includes(name) &&
          test.failureMessages.some(isAssertionFailure),
      );
      if (code !== 1 || !killed) {
        console.error(
          JSON.stringify({ code, assertions: assertions(json) }, null, 2),
        );
        throw Error("Mutation not rejected by an assertion: " + label);
      }
      console.log("REJECTED: " + label);
      for (const test of assertions(json).filter(
        (test) => test.status === "failed" && test.fullName.includes(name),
      ))
        console.log(test.fullName + "\n" + test.failureMessages.join("\n"));
    } finally {
      writeFileSync(file, original);
    }
  }
  if (status()) throw Error("Mutation restoration left dirty checkout");
  if (run(suites).code !== 0) throw Error("Restored acceptance failed");
  console.log("All named mutations rejected; restored baseline passes.");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

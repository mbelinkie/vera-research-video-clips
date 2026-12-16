// #97 sensitivity checks. Never mutate the retained worktree or live services.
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

const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !realpathSync(".").startsWith("/tmp/vera-validation-managed-") ||
  !process.env.VERA_GATE_EXECUTION ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain") ||
  !existsSync("node_modules/vitest/vitest.mjs")
)
  throw new Error("Require Conductor's clean unprivileged disposable checkout");

const route = "apps/cloud-api/src/still-import.ts";
const catalog = "packages/catalog/src/project-library.ts";
const storage = "packages/catalog/src/extension-assets.ts";
const contract = "packages/contracts/src/library.ts";
const ui = "apps/web/src/still-workspace-values.ts";
const workspace = "apps/web/src/web-page-workspace.tsx";
const suites = {
  api: [
    "apps/cloud-api/src/extension-capture.test.ts",
    "crops pinned top and clean passage pixels",
  ],
  contract: [
    "packages/contracts/src/still-crop.test.ts",
    "requires pinned identity",
  ],
  target: [
    "apps/web/src/still-workspace-values.test.ts",
    "selects only an unambiguous role",
  ],
  ready: [
    "apps/web/src/still-workspace-values.test.ts",
    "requires writer, matching scope",
  ],
  abort: [
    "apps/web/src/still-workspace-values.test.ts",
    "drops receipts after abort or replacement",
  ],
  browser: [
    "tests/e2e/research-catalog.spec.ts",
    "preview failures, stale retry and late role/source switch at 1280x800",
  ],
};
const cases = [
  [
    "write permission before read",
    route,
    "await catalog.authorizeSourceWrite(actor, projectId);",
    "await catalog.getProject(actor, projectId);",
    "api",
  ],
  [
    "capture-source association",
    route,
    "if (capture.sourceId !== sourceId)",
    "if (false)",
    "api",
  ],
  [
    "receipt revision check before object read",
    route,
    "if (!selected || selected.revisionId !== revisionId)",
    "if (!selected)",
    "api",
  ],
  [
    "exact revision passed to read",
    route,
    "      role,\n      revisionId,\n    );\n    if (",
    "      role,\n      undefined,\n    );\n    if (",
    "api",
  ],
  [
    "verified receipt revision",
    route,
    "      kept.receipt.revisionId !== revisionId ||\n",
    "",
    "api",
  ],
  [
    "verified receipt checksum",
    route,
    "      kept.receipt.sha256 !== selected.sha256 ||\n",
    "",
    "api",
  ],
  [
    "verified receipt version",
    route,
    "kept.receipt.versionId !== selected.versionId",
    "false",
    "api",
  ],
  [
    "actual captured byte checksum",
    storage,
    "digest(object.bytes) !== row.sha256",
    "false",
    "api",
  ],
  [
    "lineage in idempotency fingerprint",
    catalog,
    "...(capturePicture ? { capturePicture, pageUrl } : {}),",
    "",
    "api",
  ],
  [
    "wrong source kind before read",
    route,
    '    if (source.kind !== "web_page")\n      throw new StillImportError(',
    "    if (false)\n      throw new StillImportError(",
    "api",
  ],
  [
    "initial transaction check before output storage",
    catalog,
    "await validateCapture(tx);\n      return replay(tx);",
    "return replay(tx);",
    "api",
  ],
  [
    "transaction capture kind",
    catalog,
    '        kind !== "page_picture" ||\n',
    "",
    "api",
  ],
  [
    "transaction capture binding",
    catalog,
    "AND c.capture_id=$2 AND c.source_id=$3",
    "AND $2::uuid IS NOT NULL AND c.source_id=$3",
    "api",
  ],
  [
    "transaction source binding",
    catalog,
    "AND c.source_id=$3\n           AND a.source_id=$3",
    "AND $3::uuid IS NOT NULL\n           AND $3::uuid IS NOT NULL",
    "api",
  ],
  [
    "transaction role binding",
    catalog,
    "AND a.role=$4 AND a.revision_id=$5",
    "AND $4::text IS NOT NULL AND a.revision_id=$5",
    "api",
  ],
  [
    "transaction revision binding",
    catalog,
    "AND a.revision_id=$5 AND a.sha256=$6",
    "AND $5::uuid IS NOT NULL AND a.sha256=$6",
    "api",
  ],
  [
    "transaction input digest",
    catalog,
    "AND a.sha256=$6",
    "AND $6::text IS NOT NULL",
    "api",
  ],
  [
    "transaction captured page URL",
    catalog,
    'source.kind !== "web_page" || pageUrl !== expectedPageUrl',
    'source.kind !== "web_page"',
    "api",
  ],
  [
    "final transaction recheck",
    catalog,
    "await lockSourceIdentity(tx, projectId);\n      await validateCapture(tx);",
    "await lockSourceIdentity(tx, projectId);",
    "api",
  ],
  [
    "capture revision required",
    contract,
    "revisionId: IdSchema,\n});\nexport const StillCaptureCropRequestSchema",
    "revisionId: IdSchema.optional(),\n});\nexport const StillCaptureCropRequestSchema",
    "contract",
  ],
  [
    "capture source identity",
    ui,
    "if (!projectId || receipt.sourceId !== sourceId) return;",
    "if (!projectId) return;",
    "target",
  ],
  [
    "unambiguous capture role",
    ui,
    "    assets.length !== 1 ||\n",
    "",
    "target",
  ],
  [
    "writer eligibility",
    ui,
    "    canWrite &&\n    target.projectId",
    "    target.projectId",
    "ready",
  ],
  [
    "project eligibility",
    ui,
    "    target.projectId === scope.projectId &&\n",
    "",
    "ready",
  ],
  [
    "source eligibility",
    ui,
    "    target.sourceId === scope.sourceId &&\n",
    "",
    "ready",
  ],
  [
    "preview revision identity",
    ui,
    "    preview.key === captureCropKey(target) &&\n",
    "",
    "ready",
  ],
  ["decoded width", ui, "    preview.width === target.width &&\n", "", "ready"],
  ["decoded height", ui, "preview.height === target.height", "true", "ready"],
  [
    "late write aborted",
    ui,
    "current === started && !started.signal.aborted",
    "current === started",
    "abort",
  ],
  [
    "late write replaced",
    ui,
    "current === started && !started.signal.aborted",
    "!started.signal.aborted",
    "abort",
  ],
  [
    "retire crop on changed picture",
    workspace,
    "() => () => onCaptureCrop?.(),",
    "() => () => {},",
    "browser",
  ],
];
const scratch = mkdtempSync(join(tmpdir(), "vera97-mutations-"));
const report = join(scratch, "result.json");
function run(key) {
  const [file, title] = suites[key];
  rmSync(report, { force: true });
  const browser = key === "browser";
  const args = browser
    ? [
        "node_modules/@playwright/test/cli.js",
        "test",
        file,
        "--grep",
        title,
        "--workers=1",
        "--reporter=json",
      ]
    : [
        "node_modules/vitest/vitest.mjs",
        "run",
        "--maxWorkers=1",
        file,
        "-t",
        title,
        "--reporter=json",
        "--outputFile=" + report,
      ];
  const start = Date.now();
  const result = spawnSync(process.execPath, args, {
    stdio: browser ? ["ignore", "pipe", "inherit"] : "inherit",
    encoding: "utf8",
    timeout: 180_000,
    env: {
      ...process.env,
      CI: "1",
      ...(browser && { PLAYWRIGHT_JSON_OUTPUT_FILE: report }),
    },
  });
  if (result.error || result.signal || !existsSync(report))
    throw new Error("No terminal test report for " + title);
  const json = JSON.parse(readFileSync(report, "utf8"));
  let selected;
  if (browser) {
    const specs = [];
    function visit(suite) {
      specs.push(...(suite.specs ?? []));
      for (const child of suite.suites ?? []) visit(child);
    }
    for (const suite of json.suites ?? []) visit(suite);
    const tests = specs
      .filter((spec) => spec.title.includes(title))
      .flatMap((spec) => spec.tests);
    if (tests.length !== 1 || tests[0].results.length !== 1)
      throw new Error("Expected one browser result for " + title);
    const test = tests[0].results[0];
    selected = {
      status: test.status,
      messages: (test.errors ?? []).map((error) => error.message ?? ""),
    };
  } else {
    const tests = json.testResults
      .flatMap((entry) => entry.assertionResults ?? [])
      .filter((test) => test.fullName.includes(title));
    if (tests.length !== 1) throw new Error("Expected one test for " + title);
    selected = { status: tests[0].status, messages: tests[0].failureMessages };
  }
  console.log(
    "EXIT",
    result.status,
    "elapsedMs",
    Date.now() - start,
    title,
    selected.status,
  );
  return { code: result.status, ...selected };
}
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  const keys = [...new Set(cases.map((entry) => entry[4]))];
  for (const key of keys) {
    const baseline = run(key);
    if (baseline.code !== 0 || baseline.status !== "passed")
      throw new Error("Baseline failed: " + key);
  }
  for (const [label, file, before, after, key] of cases) {
    const original = readFileSync(file, "utf8");
    if (original.split(before).length !== 2)
      throw new Error("Mutation anchor missing or ambiguous: " + label);
    try {
      writeFileSync(file, original.replace(before, after));
      const result = run(key);
      if (
        result.code !== 1 ||
        result.status !== "failed" ||
        !result.messages.some((message) =>
          /AssertionError:|expect\(.*\)\.|Error: expect\(/s.test(message),
        )
      ) {
        console.error(label, result);
        throw new Error("Mutation was not rejected by an assertion: " + label);
      }
      console.log("REJECTED", label, result.messages[0]);
    } finally {
      writeFileSync(file, original);
    }
  }
  for (const key of keys) {
    const restored = run(key);
    if (restored.code !== 0 || restored.status !== "passed")
      throw new Error("Restored baseline failed: " + key);
  }
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout not clean");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

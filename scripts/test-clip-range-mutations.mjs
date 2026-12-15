// Exercise fail-closed range guards only in disposable Linux checkouts.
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
const light = process.argv.includes("--light");
const revisedExport = process.argv.includes("--revised-export");
const root = realpathSync(".");
const managed = root.startsWith("/tmp/vera-validation-managed-");
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !process.env.VERA_GATE_EXECUTION ||
  (!managed &&
    !(light && root.startsWith("/tmp/vera121-final.")) &&
    !(revisedExport && root.startsWith("/tmp/vera222-phase1.")))
) {
  throw Error("Use an unprivileged disposable validation checkout.");
}
const status = () =>
  managed
    ? execFileSync("git", ["status", "--porcelain"], { encoding: "utf8" })
    : "";
if (status()) throw Error("Mutation checks require a clean checkout");
const cutter = "apps/local-agent/src/clip-cutter.ts";
const catalog = "packages/catalog/src/index.ts";
const migration = "packages/db-cloud/migrations/0074_clip_range_revisions.sql";
const cutterTest = "apps/local-agent/src/clip-cutter.test.ts";
const catalogTest = "packages/catalog/src/index.test.ts";
const cases = [
  [
    "new revision-one digest marker",
    cutter,
    cutterTest,
    "refuses to adopt a new revision one package with a missing or malformed digest",
    [["cutDigestRequired: true,", "// intentionally removed for mutation"]],
  ],
  [
    "revision-two digest bootstrap",
    cutter,
    cutterTest,
    "refuses to adopt a revision two cut whose trusted digest is missing",
    [
      [
        "!missing ||\n      (input.rangeRevision ?? 1) !== 1 ||\n      manifest.cutDigestRequired !== undefined",
        "!missing",
      ],
      [
        "record.clipId !== input.clipId ||\n    (record.legacyAdopted &&\n      ((input.rangeRevision ?? 1) !== 1 ||\n        manifest.cutDigestRequired !== undefined))",
        "record.clipId !== input.clipId",
      ],
    ],
  ],
  [
    "pin version upper bound",
    cutter,
    cutterTest,
    "never resolves a pin to current media unless the version exists",
    [
      [
        "input.clipVersion < 1 ||\n    input.clipVersion > history.currentClipVersion",
        "input.clipVersion < 1",
      ],
    ],
  ],
  [
    "independent artifact digests",
    cutter,
    cutterTest,
    "detects a replaced MP4 whose manifest entry was rewritten to match",
    [
      [
        '  if (\n    createHash("sha256").update(manifestBytes).digest("hex") !==\n    record.manifestSha256\n  )',
        '  record = {...record, manifestSha256: createHash("sha256").update(manifestBytes).digest("hex"), artifacts: manifest.artifacts};\n  if (\n    createHash("sha256").update(manifestBytes).digest("hex") !==\n    record.manifestSha256\n  )',
      ],
    ],
  ],
  [
    "snapshot transaction authorization",
    catalog,
    catalogTest,
    "rechecks authoring snapshot authority at the transaction boundary for creation and replay",
    [
      [
        'await this.authorizeLocked(actor, projectId, "read");\n      const replay',
        "const replay",
      ],
    ],
  ],
  [
    "range-save authorization",
    catalog,
    catalogTest,
    "rechecks write access at the save transaction boundary",
    [
      [
        'await this.authorizeLocked(actor, projectId, "write");\n      const user = await this.getCurrentUser(actor);',
        "const user = await this.getCurrentUser(actor);",
      ],
    ],
  ],
  [
    "stale version",
    catalog,
    catalogTest,
    "leaves the clip unchanged for a stale version, an invalid range or a source overrun",
    [
      [
        'if (Number(row.version) !== parsed.expectedVersion) {\n        throw new CatalogConflictError(\n          "This clip changed elsewhere. Reload it before saving a new range."',
        'if (false) {\n        throw new CatalogConflictError(\n          "This clip changed elsewhere. Reload it before saving a new range."',
      ],
    ],
  ],
  [
    "locked reexport selection",
    catalog,
    catalogTest,
    "does not re-export an earlier version under a range saved after the guard",
    [
      [
        "reexport &&\n        reexport.selectionFingerprint !==\n          sha256Fingerprint(normalizeHistoricalSelection(clip.selection))",
        "false",
      ],
    ],
  ],
  [
    "replay before current range",
    catalog,
    catalogTest,
    "replays a completed export's request after the clip's range changed",
    [
      [
        "if (existing.rows[0]) return adoptCompatibleReplay(existing.rows[0]);",
        "if (existing.rows[0]) { assertExportable(await this.getClipCandidate(actor, projectId, clipId)); return adoptCompatibleReplay(existing.rows[0]); }",
      ],
    ],
  ],
  [
    "exact role evidence",
    catalog,
    catalogTest,
    "refuses role text derived from a different interval and evidence without a selection",
    [
      [
        "if (canonicalJson(evidence) !== canonicalJson(languageEvidence))",
        "if (false)",
      ],
    ],
  ],
  [
    "immutable archived range",
    migration,
    catalogTest,
    "keeps archived revisions immutable and serves a consistent history snapshot",
    [
      [
        "RAISE EXCEPTION 'clip range revisions are immutable history';",
        "RETURN NEW;",
      ],
    ],
  ],
];
const revisedCases = [
  [
    "completed reset",
    catalog,
    catalogTest,
    "corrects a completed library export",
    [["export_status IN ('failed', 'complete')", "export_status = 'failed'"]],
  ],
  [
    "lifetime batch membership",
    catalog,
    catalogTest,
    "corrects a completed batch export",
    [
      [
        '!reexport &&\n        history.some(\n          ({ request, relation }) =>\n            request.batch_item_id && relation !== "historical",',
        "!reexport &&\n        history.some(\n          ({ request }) => request.batch_item_id,",
      ],
    ],
  ],
  [
    "current independent root",
    catalog,
    catalogTest,
    "corrects a completed library export",
    [["if (!allHistorical || !eligibleStatus)", "if (!eligibleStatus)"]],
  ],
  [
    "ambiguous legacy identity",
    catalog,
    catalogTest,
    "corrects a completed ambiguous export",
    [
      [
        'if (currentMatch && archivedMatch) return "unknown";',
        'if (currentMatch && archivedMatch) return "historical";',
      ],
    ],
  ],
  [
    "enqueue evidence job identity",
    catalog,
    catalogTest,
    "corrects a completed library export",
    [["payload.jobId !== request.job_id ||", "false ||"]],
  ],
  [
    "enqueue version lower bound",
    catalog,
    catalogTest,
    "corrects a completed library export",
    [
      [
        "version > w.first && version <= w.last",
        "version >= w.first && version <= w.last",
      ],
    ],
  ],
  [
    "repeated selection old artifact",
    catalog,
    catalogTest,
    "corrects a completed repeat export",
    [
      [
        'request.id === reexport.sourceRequestId &&\n                relation === "current"',
        "request.id === reexport.sourceRequestId",
      ],
    ],
  ],
  [
    "historical active job",
    catalog,
    catalogTest,
    "corrects a completed active export",
    [["if (active) {", "if (false) {"]],
  ],
  [
    "revised clip cannot re-batch",
    catalog,
    catalogTest,
    "corrects a completed batch export",
    [
      [
        "Number(clipRow.range_revision) > 1 &&\n          (await this.lockedExportHistory(projectId, item.clipId, clipRow))",
        "false &&\n          (await this.lockedExportHistory(projectId, item.clipId, clipRow))",
      ],
    ],
  ],
  [
    "failed current batch save",
    catalog,
    catalogTest,
    "rolls back invalid siblings and keeps retry lineage on its batch item",
    [
      [
        'row.export_status === "failed" &&\n        history.some(',
        "false &&\n        history.some(",
      ],
    ],
  ],
  [
    "repeated selection stale retry",
    catalog,
    catalogTest,
    "failed export range correction preserves A",
    [
      [
        'request.id === parent.id && relation === "current"',
        "request.id === parent.id",
      ],
    ],
  ],
  ...cases.filter(([label]) =>
    ["range-save authorization", "replay before current range"].includes(label),
  ),
  [
    "raced replay",
    catalog,
    catalogTest,
    "adopts an export queued after the initial key lookup missed",
    [
      [
        "if (racedReplay.rows[0]) {\n        resolvedRequestId = adoptCompatibleReplay",
        "if (false && racedReplay.rows[0]) {\n        resolvedRequestId = adoptCompatibleReplay",
      ],
    ],
  ],
];
const selected = revisedExport
  ? revisedCases
  : light
    ? cases.filter(([, file]) => file === cutter)
    : cases;
const scratch = mkdtempSync(join(tmpdir(), "vera121-mutations-"));
const report = join(scratch, "report.json");
function run(suite, name) {
  rmSync(report, { force: true });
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
  if (result.signal) {
    throw Error(`Vitest terminated by ${result.signal}: ${name}`);
  }
  let json;
  try {
    json = JSON.parse(readFileSync(report, "utf8"));
  } catch (error) {
    throw Error(
      `Missing or invalid Vitest report (exit ${result.status}): ${name}`,
      {
        cause: error,
      },
    );
  }
  const matching = json.testResults
    .flatMap((file) => file.assertionResults ?? [])
    .filter((test) => test.fullName.includes(name));
  return {
    code: result.status,
    matching,
    suiteErrors: json.testResults.map(({ name, message }) => ({
      name,
      message,
    })),
  };
}
function baseline(suite, name, stage) {
  const result = run(suite, name);
  if (
    result.code !== 0 ||
    !result.matching.some((test) => test.status === "passed")
  ) {
    // The managed checkout and temporary report are deleted at exit. Emit
    // the actual assertion or suite error into the durable focused receipt.
    console.error(JSON.stringify({ stage, name, ...result }, null, 2));
    throw Error(`${stage} test did not pass: ${name}`);
  }
}
try {
  // Run the previously failing restoration and the previously unreached
  // archive guard first, so a repeat fails before the other nine subprocesses.
  const ordered = [
    ...selected.filter(
      (entry) =>
        entry[0] === "exact role evidence" ||
        entry[0] === "immutable archived range",
    ),
    ...selected.filter(
      (entry) =>
        entry[0] !== "exact role evidence" &&
        entry[0] !== "immutable archived range",
    ),
  ];
  for (const [label, file, suite, name, changes] of ordered) {
    const original = readFileSync(file, "utf8");
    let mutant = original;
    for (const [before, after] of changes) {
      if (mutant.split(before).length !== 2)
        throw Error("Mutation anchor drift: " + label);
      mutant = mutant.replace(before, after);
    }
    baseline(suite, name, "Baseline");
    try {
      writeFileSync(file, mutant);
      const { code, matching } = run(suite, name);
      if (
        code !== 1 ||
        !matching.some(
          (test) =>
            test.status === "failed" &&
            test.failureMessages.some(
              (message) =>
                /^AssertionError:/.test(message) ||
                (/^Error: expected /.test(message) &&
                  /__VITEST_(RESOLVES|REJECTS)__/.test(message)) ||
                (/^Error: promise resolved [\s\S]* instead of rejecting/.test(
                  message,
                ) &&
                  /__VITEST_REJECTS__/.test(message)) ||
                (/^Error: promise rejected [\s\S]* instead of resolving/.test(
                  message,
                ) &&
                  /__VITEST_RESOLVES__/.test(message)),
            ),
        )
      ) {
        console.error(JSON.stringify({ code, matching }, null, 2));
        throw Error("Mutation not rejected by a named assertion: " + label);
      }
      console.log("REJECTED: " + label);
    } finally {
      writeFileSync(file, original);
      if (readFileSync(file, "utf8") !== original)
        throw Error("Restoration failed: " + label);
    }
    baseline(suite, name, "Restored");
    console.log("RESTORED: " + label);
  }
  if (status()) throw Error("Mutation restoration left dirty checkout");
} finally {
  rmSync(scratch, { recursive: true, force: true });
}

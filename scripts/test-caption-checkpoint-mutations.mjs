// #716: separately mutate each publication/reader boundary in a disposable
// detached checkout; never mutate a retained branch or configured database.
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
const migration =
  "packages/db-cloud/migrations/0091_claimed_caption_checkpoints.sql";
const reader = "apps/web/src/video-transcript-records.ts";
const transcript = "packages/transcript/src/index.ts";
const worker = "apps/worker/src/pipeline.ts";
const catTest = "packages/catalog/src/index.test.ts";
const readTest = "apps/web/src/video-transcript-records.test.ts";
const txTest = "packages/transcript/src/index.test.ts";
const workerTest = "apps/worker/src/pipeline.test.ts";
const promote = "keeps a claimed caption checkpoint usable: promote";
const compete = "keeps a claimed caption checkpoint usable: competing-pointer";
const cancel = "keeps a claimed caption checkpoint usable: cancel";
const reclaim = "keeps a claimed caption checkpoint usable: reclaim";
const revoked = "keeps a claimed caption checkpoint usable: membership-revoked";
const allCases = [
  [
    "English artifact scope",
    catalog,
    "createClaimedTranscriptUpload(",
    "private async lockClaimedPublicationJob",
    'phase !== "standard" &&\n      (artifactTypes.length !== 2',
    "false &&\n      (artifactTypes.length !== 2",
    catTest,
    promote,
    /resolved.*instead of rejecting|resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "eligible caption plan",
    catalog,
    "private async assertCaptionPublicationJob",
    "private async lockCaptionPublicationPointer",
    'payload.sourcePolicy === "force-generate" ||',
    'false && (payload.sourcePolicy === "force-generate" ||',
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
    [
      '!languagesEquivalent(plan.targetLanguage, "en")\n    )',
      '!languagesEquivalent(plan.targetLanguage, "en"))\n    )',
    ],
  ],
  [
    "standard/phase exclusivity",
    catalog,
    "createClaimedTranscriptUpload(",
    "private async lockClaimedPublicationJob",
    '(phase === "standard" &&\n          existingResult.rows.some(',
    "(false &&\n          existingResult.rows.some(",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "claimed phase identity",
    catalog,
    "async finalizeTranscript(",
    "private async replayClaimedCaptionPublication",
    '((claim?.phase ?? "standard") !== phase || (phased && !claim))',
    "(phased && !claim)",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "base segment identity",
    catalog,
    "private async verifyCaptionPhaseTranscript",
    "async getActiveTranscript",
    "segment.ordinal !== ordinal ||",
    "false ||",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "base token text",
    catalog,
    "private async verifyCaptionPhaseTranscript",
    "async getActiveTranscript",
    "words.get(token.segmentId)?.[ordinal] !== token.text ||",
    "false ||",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "active pointer CAS",
    catalog,
    "private async lockCaptionPublicationPointer",
    "async readClaimedCaptionCheckpoint",
    "(row.active_transcript_version_id ?? null) !== expected ||",
    "false ||",
    catTest,
    compete,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "cancellation finalize",
    catalog,
    "private async assertCaptionPublicationJob",
    "private async lockCaptionPublicationPointer",
    "cancellation.rows.length ||",
    "false ||",
    catTest,
    cancel,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "staged grant attempt",
    catalog,
    "async uploadClaimedTranscriptArtifact",
    "async loadClaimedTranscriptTranslationSource",
    "upload.publication_attempt = $7 AND upload.created_by = $6",
    "TRUE",
    catTest,
    reclaim,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "staged grant membership",
    catalog,
    "async uploadClaimedTranscriptArtifact",
    "async loadClaimedTranscriptTranslationSource",
    "AND EXISTS (SELECT 1 FROM project_members pm\n                 WHERE pm.project_id = upload.project_id AND pm.user_id = $6\n                   AND pm.role IN ('owner', 'administrator', 'editor', 'researcher'))",
    "AND TRUE",
    catTest,
    revoked,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "staged grant cancellation",
    catalog,
    "async uploadClaimedTranscriptArtifact",
    "async loadClaimedTranscriptTranslationSource",
    "AND NOT EXISTS (SELECT 1 FROM transcription_job_cancel_requests cancel\n                 WHERE cancel.job_id = upload.job_id AND cancel.revoked_at IS NULL AND cancel.completed_at IS NULL)",
    "AND TRUE",
    catTest,
    cancel,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "replay idempotency",
    catalog,
    "private async replayClaimedCaptionPublication",
    "private async verifyCaptionPhaseTranscript",
    "result.rows[0]?.idempotency_key !== request.idempotencyKey ||",
    "false ||",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "replay pinned object",
    catalog,
    "private async replayClaimedCaptionPublication",
    "private async verifyCaptionPhaseTranscript",
    "!sameFinalizedObject(bundle.manifestObject, request.manifest)",
    "false",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "server successor reconstruction",
    catalog,
    "private async verifyCaptionPhaseTranscript",
    "async getActiveTranscript",
    "!(await isExactCaptionTimingUpgrade(before, track))",
    "false",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "base keeps job active",
    catalog,
    "async finalizeTranscript(",
    "private async replayClaimedCaptionPublication",
    'phase === "caption_base" && claim',
    "false && claim",
    catTest,
    promote,
    /caption base must report pending timing while the job remains active/i,
  ],
  [
    "database phase checkpoint shape",
    migration,
    "",
    "",
    "AND ((state = 'finalized') = (finalized_transcript_version_id IS NOT NULL))",
    "AND TRUE",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "database phase uniqueness",
    migration,
    "",
    "",
    "ADD CONSTRAINT transcript_uploads_job_phase_key UNIQUE (job_id, publication_phase),",
    "",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "database immutable receipt uniqueness",
    migration,
    "",
    "",
    "CREATE UNIQUE INDEX transcript_uploads_finalized_caption_idx",
    "CREATE INDEX transcript_uploads_finalized_caption_idx",
    catTest,
    promote,
    /resolved[\s\S]*instead of rejecting/i,
  ],
  [
    "reader status identity",
    reader,
    "",
    "",
    "status.timingUpgrade.jobId !== base.timingUpgrade!.jobId ||",
    "false ||",
    readTest,
    "retains or clears caption evidence safely for mismatch",
    /expected.*ready.*error|expected.*error/i,
  ],
  [
    "reader verifies compatible successor",
    reader,
    "",
    "",
    "!(await isExactCaptionTimingUpgrade(",
    "false && !(await isExactCaptionTimingUpgrade(",
    readTest,
    "retains or clears caption evidence safely for invalid-successor",
    /called.*1 time|expected.*0.*1/i,
  ],
  [
    "worker first availability before audio",
    worker,
    "async function resolveSourceTranscript",
    "async function alignSourceTranscript",
    "if (progressive) return { transcript, progressive: true };",
    "if (false) return { transcript, progressive: true };",
    workerTest,
    "publishes native captions before audio and preserves the verified base: complete",
    /expected.*length|expected.*1|to have a length/i,
  ],
  [
    "reader source cache identity",
    reader,
    "const loadTranscript = useMemo",
    "const enabled = Boolean(providerMediaId)",
    "[projectId, request, providerMediaId, sourceId]",
    "[projectId, request, sourceId]",
    readTest,
    "discards an in-flight upgrade after switching source scope",
    /expected false to be true|expected.*undefined.*true/i,
  ],
  [
    "selection predecessor identity",
    "apps/web/src/lifted/video-transcript-values.ts",
    "export function remapTimingSelection",
    "export function sameDisplayWords",
    "selection.trackId !== before.track.id ||",
    "false ||",
    "apps/web/src/lifted/video-transcript-values.test.ts",
    "preserves stable word indexes and rederives cue and token selections without mutating their pins",
    /expected[\s\S]*to be undefined/i,
  ],
  [
    "exact successor equality",
    transcript,
    "export async function isExactCaptionTimingUpgrade",
    "export async function normalizeTranslatedTranscript",
    "=== JSON.stringify(after)",
    '!== "__never_equal__"',
    txTest,
    "accepts only the complete versioned acoustic successor",
    /expected true to be false/i,
  ],
];

// A repair may rerun a named subset; the default still runs every case.
const selected = process.argv.slice(2);
if (selected.some((name) => !allCases.some(([label]) => label === name)))
  throw new Error("Unknown mutation case");
const cases = selected.length
  ? allCases.filter(([name]) => selected.includes(name))
  : allCases;
const temp = mkdtempSync(join(tmpdir(), "vera716-mutations-"));
const report = join(temp, "report.json");
function replaceOnce(text, before, after) {
  if (text.split(before).length !== 2)
    throw new Error("Missing/ambiguous mutation anchor: " + before);
  return text.replace(before, after);
}
function mutate(original, start, end, before, after, extra) {
  const left = start ? original.indexOf(start) : 0;
  const right = end
    ? original.indexOf(end, left + start.length)
    : original.length;
  if (left < 0 || right < 0) throw new Error("Missing mutation scope");
  let section = replaceOnce(original.slice(left, right), before, after);
  if (extra) section = replaceOnce(section, ...extra);
  return original.slice(0, left) + section + original.slice(right);
}
function run(suites, titles) {
  rmSync(report, { force: true });
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      ...suites,
      "-t",
      titles.join("|"),
      "--reporter=json",
      "--outputFile=" + report,
    ],
    {
      encoding: "utf8",
      timeout: 180_000,
      env: Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) => !key.includes("_TEST_PG_"),
        ),
      ),
    },
  );
  if (result.error || result.signal || !existsSync(report))
    throw new Error(
      "Missing terminal regression result: " +
        titles.join("|") +
        "\n" +
        result.stderr,
    );
  const tests = JSON.parse(readFileSync(report, "utf8"))
    .testResults.flatMap((file) => file.assertionResults ?? [])
    .filter((test) => titles.some((title) => test.fullName.includes(title)));
  if (tests.length !== titles.length)
    throw new Error(
      "Expected exact named assertion count: " + titles.join("|"),
    );
  return { exit: result.status, tests };
}
const suites = [...new Set(cases.map((c) => c[6]))];
const titles = [...new Set(cases.map((c) => c[7]))];
const baseline = () => {
  const result = run(suites, titles);
  if (
    result.exit !== 0 ||
    result.tests.some((test) => test.status !== "passed")
  )
    throw new Error(
      "Baseline failure: " +
        JSON.stringify(result.tests.filter((test) => test.status !== "passed")),
    );
  console.log("BASELINE PASS", result.tests.length);
};
try {
  console.log("Candidate SHA", git("rev-parse", "HEAD"));
  baseline();
  let misses = 0;
  for (const [
    name,
    file,
    start,
    end,
    before,
    after,
    suite,
    title,
    expected,
    extra,
  ] of cases) {
    const original = readFileSync(file, "utf8");
    try {
      writeFileSync(file, mutate(original, start, end, before, after, extra));
      const result = run([suite], [title]);
      const test = result.tests[0];
      if (
        result.exit !== 1 ||
        test.status !== "failed" ||
        !test.failureMessages.some((message) => expected.test(message))
      ) {
        misses++;
        console.log(
          "UNEXPECTED",
          name,
          result.exit,
          test.status,
          test.failureMessages?.[0]?.slice(0, 700),
        );
      } else
        console.log("REJECTED", name, test.failureMessages[0].slice(0, 350));
    } catch (error) {
      misses++;
      console.log("UNEXPECTED", name, String(error).slice(0, 1200));
    } finally {
      writeFileSync(file, original);
    }
  }
  baseline();
  if (git("status", "--porcelain"))
    throw new Error("Mutation checkout was not restored");
  if (misses) throw new Error("Unproved mutation guards: " + misses);
} finally {
  rmSync(temp, { recursive: true, force: true });
}

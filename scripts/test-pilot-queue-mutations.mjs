// Regression sensitivity checks for #277. Never run in a retained worktree,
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
const queue = "tests/infra/pilot-queue-red.test.ts";
const worker = "tests/infra/pilot-worker.test.ts";
const operator = "apps/cloud-api/src/pilot-operations.ts";
const operatorTests = "apps/cloud-api/src/pilot-operations.test.ts";
const privateTitle = "private queue excludes other owners";
const runningTitle = "running cancellation uses the lease";
const workerTitle = "rotates ten real fixture publications";
const operatorTitle = "private transcription operator strictly binds";
const cases = [
  [
    "automatic backfill submitter attribution",
    catalog,
    "private async enqueueMissingProjectLocalVideos(",
    "private async ",
    "candidate.added_by == null ? null : String(candidate.added_by)",
    "actor.userId",
    queue,
    "automatic backfill attributes the source submitter",
  ],
  [
    "durable fairness cursor update",
    catalog,
    "async claimTranscriptionJob(",
    "async heartbeatTranscriptionJob(",
    "ON CONFLICT (submitter_id) DO UPDATE SET service_ordinal = EXCLUDED.service_ordinal",
    "ON CONFLICT (submitter_id) DO NOTHING",
    worker,
    workerTitle,
  ],
  [
    "operator origin",
    operator,
    "const privateRequest =",
    "app.post(peoplePath",
    "headers.origin !== undefined ||",
    "false ||",
    operatorTests,
    operatorTitle,
  ],
  [
    "operator token",
    operator,
    "const privateRequest =",
    "app.post(peoplePath",
    "!timingSafeEqual(tokenDigest(supplied), expected)",
    "false",
    operatorTests,
    operatorTitle,
  ],
  [
    "cancel-first publication fence",
    catalog,
    "",
    "",
    "await this.hasPendingPrivateCancellation(claim.jobId, claim.attempt)",
    "false",
    worker,
    workerTitle,
  ],
  [
    "cancel-first failure settlement",
    catalog,
    "async failTranscriptionJob(",
    "",
    "await this.hasPendingPrivateCancellation(jobId, failure.attempt)",
    "false",
    worker,
    workerTitle,
  ],
  [
    "stale generation",
    catalog,
    "async cancelPilotTranscription(",
    "async producerTranscriptionCounts",
    "Number(job.generation) !== command.expectedGeneration ||",
    "false ||",
    queue,
    runningTitle,
  ],
  [
    "public write disk fence",
    "apps/cloud-api/src/app.ts",
    "",
    "",
    "if (await gate.diskPaused()) throw new PilotWritesPausedError();",
    "if (false) throw new PilotWritesPausedError();",
    queue,
    "existing disk guard refuses",
  ],
  [
    "private cancel maintenance fence",
    operator,
    "const queue = people.queue;",
    "",
    "(await gate.diskPaused())",
    "false",
    operatorTests,
    operatorTitle,
  ],
  ...[
    ["personOutstanding", "per-person outstanding limit refuses"],
    ["projectOutstanding", "per-project outstanding limit refuses"],
    ["personDaily", "per-person daily limit survives"],
    ["projectDaily", "per-project daily limit counts"],
  ].map(([key, title]) => [
    key,
    "packages/catalog/src/pilot-transcription-policy.ts",
    "",
    "",
    "usage[key] >= limits[key]",
    'key !== "' + key + '" && usage[key] >= limits[key]',
    queue,
    title,
  ]),
  [
    "durable fairness",
    catalog,
    "const candidate = await this.database.query<DbRow>(\n        fair",
    "const row = candidate.rows[0]",
    "ranked.service_ordinal NULLS FIRST, ranked.oldest",
    "ranked.oldest",
    worker,
    workerTitle,
  ],
  [
    "configured Producer",
    catalog,
    "private async requirePilotQueueProducer",
    "async pilotTranscriptionQueue",
    "subject !== this.pilotAdmission.producerSubject",
    "false",
    queue,
    privateTitle,
  ],
  [
    "private owner scope",
    catalog,
    "const pilotOperatorScope",
    "export type PilotTranscriptionAdmissionPolicy",
    "pm.role = 'owner'",
    "pm.role IN ('owner', 'administrator', 'editor', 'researcher')",
    queue,
    privateTitle,
  ],
  [
    "private operator token and browser fence",
    operator,
    "const queue = people.queue;",
    "",
    "if (!privateRequest(request.headers))",
    "if (false)",
    operatorTests,
    operatorTitle,
  ],
  [
    "private deployment binding",
    operator,
    "const queue = people.queue;",
    "",
    "producerSubject !== people.producerSubject",
    "false",
    operatorTests,
    operatorTitle,
  ],
  [
    "worker disk fence",
    "scripts/pilot-host/worker.ts",
    "export function pilotWorkerDiskWrite",
    "",
    "if (await disk.paused())",
    "if (false)",
    worker,
    workerTitle,
  ],
  [
    "stale attempt",
    catalog,
    "async cancelPilotTranscription(",
    "async producerTranscriptionCounts",
    "Number(job.attempt) !== command.expectedAttempt ||",
    "false ||",
    queue,
    runningTitle,
  ],
  [
    "terminal state",
    catalog,
    "async cancelPilotTranscription(",
    "async producerTranscriptionCounts",
    '!["queued", "claimed", "processing"].includes(String(job.state))',
    "false",
    queue,
    runningTitle,
  ],
  [
    "idempotency binding",
    catalog,
    "async cancelPilotTranscription(",
    "async producerTranscriptionCounts",
    "replay.rows[0].request_sha256 !== digest",
    "false",
    queue,
    privateTitle,
  ],
  [
    "shared dependency settlement",
    catalog,
    "async cancelPilotTranscription(",
    "async producerTranscriptionCounts",
    "WHERE job_id=$2 AND state=ANY($3::text[])",
    "WHERE job_id=$2 AND state=ANY($3::text[]) AND false",
    queue,
    privateTitle,
  ],
];
const temp = mkdtempSync(join(tmpdir(), "vera277-mutations-"));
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
        ([key]) =>
          !key.startsWith("VERA50_TEST_PG_") &&
          !key.startsWith("VERA53_TEST_PG_"),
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
  if (
    section.split(before).length !==
    (before === "(await gate.diskPaused())" ? 3 : 2)
  )
    throw new Error("Mutation anchor is missing or ambiguous: " + before);
  return (
    original.slice(0, left) +
    section.replaceAll(before, after) +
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
          /AssertionError|expected.*(to|received)|promise resolved/is.test(
            message,
          ),
        )
      ) {
        console.error("Unexpected mutation result", name, result.test);
        throw new Error("No expected assertion rejected mutation: " + name);
      }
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

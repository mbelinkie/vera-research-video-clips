// Local-only mutation sensitivity for RS#280. Never mutate the candidate,
// dependency tree, retained worktree, or any service. Each negative control
// runs only against a disposable tracked-source archive and synthetic tests.
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const root = await realpath(process.cwd());
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !root.startsWith("/tmp/") ||
  process.env.CI !== "1"
)
  throw new Error("Require the unprivileged managed Linux checkout");
function run(command, args, cwd = root) {
  return spawnSync(command, args, {
    cwd,
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  });
}
const status = run("git", ["status", "--porcelain", "--untracked-files=no"]);
if (status.status !== 0 || status.stdout.trim())
  throw new Error("Require clean committed tracked source");
const scratch = await mkdtemp(join(tmpdir(), "vera280-sensitivity-"));
const people = "scripts/producer-controls/people.ts";
const pureTest = "tests/infra/producer-people.test.ts";
const catalog = "packages/catalog/src/index.ts";
const browser = "apps/cloud-api/src/browser-auth/routes.ts";
const browserTest = "apps/cloud-api/src/browser-auth/routes.test.ts";
const operator = "apps/cloud-api/src/pilot-operations.ts";
const operatorTest = "apps/cloud-api/src/pilot-operations.test.ts";
const staleCookie =
  "rejects an untouched stale cookie after catalog revoke and regrant";
const privateOperator =
  "private people operator binds deployment, token and maintenance admission";
const crossScope =
  "refuses cross-project global removal and mismatched immutable subject";
const checks = [
  [
    "identity",
    people,
    "layers.membership.subject !== layers.account.subject",
    "false",
    pureTest,
    crossScope,
  ],
  [
    "role",
    people,
    "storedInviteRole(target.role)\n      )",
    "v.role\n      )",
    pureTest,
    "refuses role conflict researcher",
  ],
  [
    "order",
    people,
    'const removeOrder = ["membership", "account"]',
    'const removeOrder = ["account", "membership"]',
    pureTest,
    "uses the required independent invite and removal order",
  ],
  [
    "journal intent",
    people,
    "await save(); // intent precedes any provider side effect",
    "/* synthetic negative control */",
    pureTest,
    "does not write without durable baseline and per-step intent",
  ],
  [
    "version",
    catalog,
    "before.revision !== input.expectedRevision",
    "false",
    browserTest,
    staleCookie,
  ],
  [
    "session generation",
    browser,
    "session.admissionGeneration !== admission.generation",
    "false",
    browserTest,
    staleCookie,
  ],
  [
    "protected scope",
    people,
    'mode !== "invite" && o.otherMemberships !== 0',
    "false",
    pureTest,
    crossScope,
  ],
  [
    "operator authentication",
    operator,
    "!timingSafeEqual(tokenDigest(supplied), expected)",
    "false",
    operatorTest,
    privateOperator,
  ],
  [
    "operator producer binding",
    operator,
    "input.producerSubject !== people.producerSubject ||",
    "false ||",
    operatorTest,
    privateOperator,
  ],
  [
    "operator protocol shape",
    operator,
    "protocol: z.literal(2),",
    "protocol: z.number(),",
    operatorTest,
    privateOperator,
  ],
  [
    "journal unresolved operation",
    "scripts/producer-controls/people-journal.ts",
    '(r.status === "pending" || r.status === "undoing")',
    "false",
    pureTest,
    "refuses a fresh cross-project operation ID while a durable operation is unresolved",
  ],
  [
    "backup maintenance",
    operator,
    "return pilotBackupGateIsActive(this.objectRoot);",
    "return Promise.resolve(false);",
    operatorTest,
    privateOperator,
  ],
  [
    "disk maintenance",
    operator,
    "return this.disk ? this.disk.paused() : false;",
    "return false;",
    operatorTest,
    privateOperator,
  ],
];
async function test(file, name, expectFailure) {
  const report = join(scratch, "sensitivity-report.json");
  await rm(report, { force: true });
  const result = run(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      "--no-cache",
      "--configLoader",
      "runner",
      file,
      "-t",
      name,
      "--reporter=json",
      "--outputFile",
      report,
    ],
    scratch,
  );
  if (result.error || result.signal)
    throw new Error("Test process did not exit normally");
  const json = JSON.parse(await readFile(report, "utf8"));
  const assertions = json.testResults.flatMap(
    (suite) => suite.assertionResults,
  );
  const relevant = assertions.filter((assertion) =>
    assertion.fullName.includes(name),
  );
  const failed = assertions.filter(
    (assertion) => assertion.status === "failed",
  );
  if (
    relevant.length === 0 ||
    (expectFailure
      ? result.status !== 1 ||
        failed.length === 0 ||
        failed.some(
          (assertion) =>
            !relevant.includes(assertion) ||
            !assertion.failureMessages.some((message) =>
              /AssertionError|expected/i.test(message),
            ),
        )
      : result.status !== 0 ||
        !relevant.some((assertion) => assertion.status === "passed") ||
        failed.length !== 0)
  ) {
    process.stderr.write(result.stdout + result.stderr);
    console.error(
      JSON.stringify(
        {
          expectedFailure: expectFailure,
          exitCode: result.status,
          relevant: relevant.map(({ fullName, status, failureMessages }) => ({
            fullName,
            status,
            failureMessages,
          })),
          failed: failed.map(({ fullName, failureMessages }) => ({
            fullName,
            failureMessages,
          })),
        },
        null,
        2,
      ),
    );
    throw new Error("Unexpected sensitivity result for " + name);
  }
}
try {
  const archive = run("bash", [
    "-o",
    "pipefail",
    "-c",
    'git archive HEAD | tar -x -C "$1"',
    "archive",
    scratch,
  ]);
  if (archive.status !== 0) throw new Error("Tracked source archive failed");
  // Hardlink installed files, preserve the relative workspace package links.
  // Unlike symlinking the entire node_modules, this resolves workspace imports
  // to the scratch source. No install or dependency mutation.
  const deps = run("cp", [
    "-al",
    join(root, "node_modules"),
    join(scratch, "node_modules"),
  ]);
  if (
    deps.status !== 0 ||
    (await realpath(join(scratch, "node_modules/@research-video/catalog"))) !==
      join(scratch, "packages/catalog")
  )
    throw new Error("Scratch dependency binding failed");
  for (const [label, file, from, to, testFile, name] of checks) {
    const path = join(scratch, file);
    const original = await readFile(path, "utf8");
    if (original.split(from).length !== 2)
      throw new Error("Nonunique negative control: " + label);
    await test(testFile, name, false);
    try {
      await writeFile(path, original.replace(from, to));
      await test(testFile, name, true);
    } finally {
      await writeFile(path, original);
    }
    await test(testFile, name, false);
    console.log(
      label +
        ": baseline passed; negative control rejected; restored baseline passed",
    );
  }
} finally {
  await rm(scratch, { recursive: true, force: true });
}

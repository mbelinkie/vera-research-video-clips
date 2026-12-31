// Local-only mutation sensitivity for RS#280 and RS#979. Never mutate the candidate,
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
  "removes across projects but refuses a mismatched immutable subject";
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
    "single-project revision",
    catalog,
    'if (before.revision !== input.expectedRevision)\n          throw new CatalogConflictError("People state changed.");\n        if (input.action === "permission")',
    'if (false)\n          throw new CatalogConflictError("People state changed.");\n        if (input.action === "permission")',
    browserTest,
    staleCookie,
  ],
  [
    "whole-account revision",
    catalog,
    'if (before.revision !== input.expectedRevision)\n          throw new CatalogConflictError("People state changed.");\n        if (before.pending)',
    'if (false)\n          throw new CatalogConflictError("People state changed.");\n        if (before.pending)',
    "packages/catalog/src/project-creation-permission.test.ts",
    "refuses whole-account removal against a stale revision",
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
    'mode === "undo" && o.otherMemberships !== 0',
    "false",
    pureTest,
    "rejects undo after membership/version drift or other membership",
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
const publicChecks = [
  [
    "explicit public authentication mode",
    "packages/config/src/index.ts",
    'productionPilot && config.pilotPublicAuthMode !== "vera"',
    "false",
    "packages/config/src/index.test.ts",
    "requires explicit VERA mode and rejects stale Access configuration",
  ],
  [
    "dedicated public port",
    "packages/config/src/index.ts",
    "config.cloudApiPort === 43_111 || config.cloudApiPort < 1024",
    "config.cloudApiPort < 1024",
    "packages/config/src/index.test.ts",
    "requires explicit VERA mode and rejects stale Access configuration",
  ],
  [
    "forwarded network socket trust",
    "apps/cloud-api/src/public-client-limit.ts",
    "!trusted.has(peer) ||",
    "false ||",
    "apps/cloud-api/src/public-client-limit.test.ts",
    "shares a fallback for missing, malformed, duplicate and untrusted headers",
  ],
  [
    "duplicate forwarded network header",
    "apps/cloud-api/src/public-client-limit.ts",
    "occurrences !== 1",
    "false",
    "apps/cloud-api/src/public-client-limit.test.ts",
    "shares a fallback for missing, malformed, duplicate and untrusted headers",
  ],
  [
    "public global ceiling",
    "apps/cloud-api/src/usage-limits.ts",
    "if (globalWait) return globalWait;",
    "void globalWait;",
    "apps/cloud-api/src/usage-limits.test.ts",
    "admits both public ceilings atomically, without recording refused keys",
  ],
  [
    "public network ceiling",
    "apps/cloud-api/src/usage-limits.ts",
    "const wait = this.networks.waitMs(network);",
    "const wait = 0;",
    "apps/cloud-api/src/usage-limits.test.ts",
    "admits both public ceilings atomically, without recording refused keys",
  ],
  [
    "early login before shared durable lease",
    "apps/cloud-api/src/app.ts",
    "if (browserBoundary?.admitPublicLogin)",
    "if (false && browserBoundary?.admitPublicLogin)",
    operatorTest,
    "limits public login before catalog or provider work, even with rotating spoofed headers",
  ],
  [
    "pair creation rate despite consumption",
    "apps/cloud-api/src/chrome-connection.ts",
    "const wait = publicPairings.take(owner);",
    "const wait = 0;",
    "apps/cloud-api/src/chrome-connection.test.ts",
    "bounds public pair creation even after consumption, with a global cap and shared fallback",
  ],
  [
    "signed-out requests bounded by network",
    "apps/cloud-api/src/front-door/adapter.ts",
    "if (shared && !known && publicClientKey)",
    "if (false && shared && !known && publicClientKey)",
    "apps/cloud-api/src/front-door/adapter.test.ts",
    "shares the same small allowance across signed-out requests from one network",
  ],
  [
    "tunnel private route denial",
    "scripts/pilot-host/tunnel.ts",
    "path: ^/(cloud-api/)?__(maintenance|operator)(/|$)",
    "path: ^/unrelated$",
    "tests/infra/pilot-host.test.ts",
    "forwards one exact hostname to loopback, blocks operator paths and ends in 404",
  ],
  [
    "tunnel catch-all denial",
    "scripts/pilot-host/tunnel.ts",
    "  - service: http_status:404",
    "  - service: http://127.0.0.1:43211",
    "tests/infra/pilot-host.test.ts",
    "forwards one exact hostname to loopback, blocks operator paths and ends in 404",
  ],
  [
    "stale public mode diagnostics",
    "scripts/pilot-host/reachability.ts",
    'body.pilotPublicAuthMode === "vera"',
    "true",
    "tests/infra/pilot-reachability.test.ts",
    "requires the exact operator origin and port, without redirects",
  ],
  [
    "public cache refusal",
    "scripts/pilot-host/reachability.ts",
    "requireUncached &&\n      (!response.headers",
    "false &&\n      (!response.headers",
    "tests/infra/pilot-reachability.test.ts",
    "rejects redirects, HTML, cached JSON and a signed-in response; never sends credentials",
  ],
  [
    "public redirect refusal",
    "scripts/pilot-host/reachability.ts",
    "response.redirected ||",
    "false ||",
    "tests/infra/pilot-reachability.test.ts",
    "rejects redirects, HTML, cached JSON and a signed-in response; never sends credentials",
  ],
  [
    "new explicit public boundary consent",
    "scripts/producer-controls/model.ts",
    's.confirmations["public-vera-boundary"] &&',
    "true &&",
    "tests/infra/producer-controls.test.ts",
    "requires the new boundary confirmation and exact local pilot even while paused",
  ],
];
const args = process.argv.slice(2);
if (
  args.length &&
  (args.length !== 1 || !["--public-boundary", "--revisions"].includes(args[0]))
)
  throw new Error("Unknown sensitivity suite selection");
const selected =
  args[0] === "--public-boundary"
    ? publicChecks
    : args[0] === "--revisions"
      ? checks.filter(([label]) => label.endsWith(" revision"))
      : [...checks, ...publicChecks];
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
              /AssertionError|expected|Error: promise resolved [\s\S]* instead of rejecting/i.test(
                message,
              ),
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
  for (const [label, file, from, to, testFile, name] of selected) {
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

/** Opt-in, synthetic #279 final acceptance. Run only in a disposable,
 * unprivileged Linux checkout under the shared validation slot.
 * No real pilot environment, provider, credentials or native jobs. */
import { spawnSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const cwd = realpathSync(process.cwd());
if (
  process.platform !== "linux" ||
  process.getuid?.() === 0 ||
  !cwd.startsWith("/tmp/")
)
  throw new Error("Requires an unprivileged disposable Linux-local checkout.");
const git = (...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
if (git("rev-parse", "--show-toplevel") !== cwd || git("status", "--porcelain"))
  throw new Error("Require a clean disposable checkout.");
const sha = git("rev-parse", "HEAD");
console.log(
  "Pilot #279 acceptance",
  process.argv[2],
  "SHA",
  sha,
  "node",
  process.version,
);
const scratch = mkdtempSync(join(tmpdir(), "vera279-accept-"));
const vitest = resolve("node_modules/vitest/vitest.mjs");
let preserveScratch = false;

function run(command, args, env = {}, capture = false) {
  console.log("COMMAND", command, JSON.stringify(args));
  const started = Date.now();
  const result = spawnSync(command, args, {
    cwd,
    env: { ...process.env, ...env, CI: "1" },
    encoding: "utf8",
    stdio: capture ? "pipe" : "inherit",
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  if (capture) {
    process.stdout.write(result.stdout ?? "");
    process.stderr.write(result.stderr ?? "");
  }
  console.log("EXIT", result.status, "elapsed_ms", Date.now() - started);
  if (result.error) throw result.error;
  return result.status;
}
function checked(command, args, env) {
  if (run(command, args, env) !== 0)
    throw new Error("Acceptance command failed.");
}

const access = "tests/infra/access-intent.test.ts";
const reach = "tests/infra/pilot-reachability.test.ts";
const notice = "apps/cloud-api/src/planned-downtime.test.ts";
const routes = "apps/cloud-api/src/browser-auth/routes.test.ts";
const host = "tests/infra/pilot-host.test.ts";
const authCase = "projects host-wide downtime only to registered sessions";
const exactCase = "requires the exact operator origin and port";
const mutationCases = [
  [
    "missing/corrupt intent fails closed",
    "scripts/pilot-host/access-intent.ts",
    "version: 1, api: false, tunnel: false",
    "version: 1, api: true, tunnel: true",
    access,
    "fails closed for missing",
  ],
  [
    "pending-update access guard",
    "scripts/pilot-host/access-intent.ts",
    "  await assertNoPendingUpdate(home);",
    "  // mutation: pending update check omitted",
    access,
    "rejects new openings during a pending update",
  ],
  [
    "exact operator origin",
    "scripts/pilot-host/reachability.ts",
    "body.publicOrigin === publicOrigin && body.publicPort === publicPort",
    "body.publicPort === publicPort",
    reach,
    exactCase,
  ],
  [
    "exact operator port",
    "scripts/pilot-host/reachability.ts",
    "body.publicOrigin === publicOrigin && body.publicPort === publicPort",
    "body.publicOrigin === publicOrigin",
    reach,
    exactCase,
  ],
  [
    "positive protected response",
    "scripts/pilot-host/reachability.ts",
    "body?.authenticated === false && body.registered === false",
    "Boolean(body)",
    reach,
    "rejects redirects, HTML, cached JSON",
  ],
  [
    "AC-only assertion",
    "scripts/pilot-host/reachability.ts",
    'input.power === "ac"',
    "true",
    reach,
    "starts only on ready AC",
  ],
  [
    "exact verified admin",
    "apps/cloud-api/src/planned-downtime.ts",
    "actor.externalSubject === this.adminSubject",
    "Boolean(actor.externalSubject)",
    notice,
    "rejects unrelated and missing admin authority",
  ],
  [
    "exact expiry",
    "apps/cloud-api/src/planned-downtime.ts",
    "Date.parse(notice.endsAt) > this.now()",
    "Date.parse(notice.endsAt) >= this.now()",
    notice,
    "persists private state with revision changes",
  ],
  [
    "browser origin",
    "apps/cloud-api/src/browser-auth/routes.ts",
    "!matchesExactOrigin(request.headers.origin, options.publicOrigin)",
    "false",
    routes,
    authCase,
  ],
  [
    "browser CSRF",
    "apps/cloud-api/src/browser-auth/routes.ts",
    '!sessions.verifyCsrf(session, request.headers["x-vera-csrf"])',
    "false",
    routes,
    authCase,
  ],
  [
    "terminal backup notification",
    "scripts/pilot-host/operations.ts",
    "        await (options.waitForRetry ?? sleep)(3 * 60_000);",
    "        await report().catch(() => undefined);\n        await (options.waitForRetry ?? sleep)(3 * 60_000);",
    host,
    "retries an unreachable drain probe once before recording and notifying",
  ],
];
function mutations() {
  // Baseline and restored runs must both pass the exact same focused tests.
  const files = [...new Set(mutationCases.map((entry) => entry[4]))];
  const filter = [...new Set(mutationCases.map((entry) => entry[5]))].join("|");
  const baseline = ["run", "--maxWorkers=1", ...files, "-t", filter];
  checked(process.execPath, [vitest, ...baseline]);
  for (const [
    label,
    file,
    before,
    after,
    testFile,
    testName,
  ] of mutationCases) {
    const path = resolve(file);
    const source = readFileSync(path, "utf8");
    if (source.split(before).length !== 2)
      throw new Error("Mutation anchor changed: " + label);
    const report = join(scratch, "mutation.json");
    rmSync(report, { force: true });
    try {
      writeFileSync(path, source.replace(before, after));
      const status = run(
        process.execPath,
        [
          vitest,
          "run",
          "--maxWorkers=1",
          testFile,
          "-t",
          testName,
          "--reporter=json",
          "--outputFile",
          report,
        ],
        {},
        true,
      );
      if (status !== 1)
        throw new Error(
          "Mutation did not produce expected test failure: " + label,
        );
      const result = JSON.parse(readFileSync(report, "utf8"));
      const assertions = result.testResults.flatMap(
        (entry) => entry.assertionResults ?? [],
      );
      if (
        !assertions.some(
          (entry) =>
            entry.status === "failed" && entry.fullName?.includes(testName),
        )
      )
        throw new Error(
          "Mutation failed without the intended test assertion: " + label,
        );
      console.log("EXPECTED MUTATION FAILURE:", label);
    } finally {
      writeFileSync(path, source);
    }
  }
  checked(process.execPath, [vitest, ...baseline]);
}
async function postgres() {
  const bin = "/usr/lib/postgresql/16/bin";
  const data = join(scratch, "pg");
  const server = createServer();
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  const port = server.address().port;
  await new Promise((ready) => server.close(ready));
  checked(join(bin, "initdb"), [
    "-D",
    data,
    "--auth=trust",
    "--no-locale",
    "--encoding=UTF8",
  ]);
  try {
    preserveScratch = true;
    checked(join(bin, "pg_ctl"), [
      "-D",
      data,
      "-l",
      join(scratch, "postgres.log"),
      "-o",
      "-h 127.0.0.1 -p " + port + " -k " + scratch,
      "-w",
      "-t",
      "20",
      "start",
    ]);
    checked(
      process.execPath,
      [
        vitest,
        "run",
        "--maxWorkers=1",
        "tests/integration/pilot-update.postgres.test.ts",
      ],
      {
        VERA268_TEST_PG_ADMIN_URL:
          "postgresql://" +
          encodeURIComponent(userInfo().username) +
          ":throwaway-pw@127.0.0.1:" +
          port +
          "/postgres",
        VERA53_TEST_PG_BIN: bin,
      },
    );
  } finally {
    const status = run(join(bin, "pg_ctl"), ["-D", data, "status"]);
    if (status === 0)
      checked(join(bin, "pg_ctl"), ["-D", data, "-m", "fast", "-w", "stop"]);
    else if (status !== 3)
      throw new Error("Unable to confirm disposable PostgreSQL is stopped.");
    preserveScratch = false;
  }
}
function browser() {
  const timeline = "/work/VERA Script to Timeline";
  const bundle = execFileSync(
    "git",
    [
      "-c",
      "safe.directory=" + timeline,
      "-C",
      timeline,
      "show",
      "origin/main:docs/prototypes/issue-1104/tl1104-shell-r2-approved.zip",
    ],
    { maxBuffer: 4 * 1024 * 1024 },
  );
  const digest = createHash("sha256").update(bundle).digest("hex");
  if (
    digest !==
    "dc9c39fb59f7f8e78c1eb3ec92a476f49cbe0d076802b3ea4bbc818afe6e7483"
  )
    throw new Error("Locked reference digest mismatch.");
  console.log("Locked r2 SHA256", digest);
  const zip = join(scratch, "r2.zip");
  writeFileSync(zip, bundle);
  const prefix = "exports/TL1104-ticket/source/";
  for (const name of ["TL1104 VERA shell r2.dc.html", "support.js"])
    writeFileSync(
      join(scratch, name),
      execFileSync("unzip", ["-p", zip, prefix + name], {
        maxBuffer: 2 * 1024 * 1024,
      }),
    );
  checked("npm", ["run", "build:web"]);
  checked(
    process.execPath,
    [
      resolve("node_modules/@playwright/test/cli.js"),
      "test",
      "--config",
      "playwright.auth.config.ts",
      "tests/e2e/browser-auth.spec.ts",
      "--workers=1",
      "--grep",
      "host admin can publish a global notice",
      "--reporter=list",
    ],
    {
      VERA279_R2_REFERENCE: pathToFileURL(
        join(scratch, "TL1104 VERA shell r2.dc.html"),
      ).href,
    },
  );
}
try {
  switch (process.argv[2]) {
    case "mutations":
      mutations();
      break;
    case "postgres":
      await postgres();
      break;
    case "browser":
      browser();
      break;
    default:
      throw new Error("Expected mutations, postgres or browser.");
  }
} finally {
  if (preserveScratch)
    console.error(
      "Retaining isolated PostgreSQL scratch for safe cleanup:",
      scratch,
    );
  else rmSync(scratch, { recursive: true, force: true });
  if (git("status", "--porcelain"))
    throw new Error("Disposable checkout is not restored cleanly.");
}

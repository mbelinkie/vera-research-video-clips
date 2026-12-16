// Reproducible opt-in acceptance against a brand-new local PostgreSQL cluster.
// Run as an ordinary user; never uses any configured pilot database.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  realpathSync,
} from "node:fs";
import { createServer } from "node:net";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.getuid?.() === 0) throw new Error("Run as an unprivileged user");
const mutations = process.argv.includes("--mutations");
const git = (...args) => execFileSync("git", args, { encoding: "utf8" }).trim();
if (
  mutations &&
  (process.platform !== "linux" ||
    !realpathSync(".").startsWith("/tmp/") ||
    !process.env.VERA_GATE_EXECUTION ||
    git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
    git("status", "--porcelain"))
)
  throw new Error(
    "Mutation checks require a clean managed disposable Linux checkout",
  );
const versions = existsSync("/usr/lib/postgresql")
  ? readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a))
  : [];
const bin =
  process.env.VERA53_TEST_PG_BIN ??
  (versions[0] ? join("/usr/lib/postgresql", versions[0], "bin") : "");
if (!bin || !existsSync(join(bin, "initdb")))
  throw new Error("Set VERA53_TEST_PG_BIN to PostgreSQL's bin directory");
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const root = mkdtempSync(join(tmpdir(), "vera277-pg-"));
const data = join(root, "data");
const run = (command, args) =>
  execFileSync(join(bin, command), args, { stdio: "inherit", timeout: 60_000 });
let started = false;
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera277_admin",
    "--auth-local=trust",
    "--auth-host=scram-sha-256",
    "--no-locale",
    "--encoding=UTF8",
  ]);
  run("pg_ctl", [
    "-D",
    data,
    "-l",
    join(root, "postgres.log"),
    "-o",
    `-h 127.0.0.1 -p ${port} -k ${root}`,
    "-w",
    "-t",
    "30",
    "start",
  ]);
  started = true;
  const password = randomBytes(24).toString("hex");
  run("psql", [
    "-h",
    root,
    "-p",
    String(port),
    "-U",
    "vera277_admin",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    `CREATE ROLE vera277_fixture LOGIN CREATEDB NOSUPERUSER NOCREATEROLE PASSWORD '${password}'`,
    "-c",
    "CREATE DATABASE vera277_migrations OWNER vera277_fixture",
  ]);
  const url = `postgresql://vera277_fixture:${password}@127.0.0.1:${port}/postgres`;
  // The migration tests create isolated schemas, which requires CREATE on the
  // database (CREATEDB alone does not grant it on the admin-owned postgres DB).
  const migrationUrl = new URL("vera277_migrations", url).href;
  const suite = "tests/integration/pilot-host.postgres.test.ts";
  const reportPath = join(root, "results.json");
  function fixture(suite, title) {
    rmSync(reportPath, { force: true });
    const start = Date.now();
    const result = spawnSync(
      process.execPath,
      [
        "node_modules/vitest/vitest.mjs",
        "run",
        "--maxWorkers=1",
        suite,
        ...(title ? ["-t", title] : []),
        "--reporter=json",
        "--outputFile=" + reportPath,
      ],
      {
        stdio: "inherit",
        env: {
          ...process.env,
          VERA53_TEST_PG_BIN: bin,
          VERA53_TEST_PG_ADMIN_URL: url,
          CLOUD_DATABASE_TEST_URL: migrationUrl,
        },
      },
    );
    if (result.error || result.signal || !existsSync(reportPath))
      throw new Error("Missing terminal PostgreSQL fixture result");
    const assertions = JSON.parse(readFileSync(reportPath, "utf8"))
      .testResults.flatMap((file) => file.assertionResults ?? [])
      .filter((test) => !title || test.fullName.includes(title));
    console.log(
      JSON.stringify(
        assertions.map(({ fullName, status, failureMessages }) => ({
          fullName,
          status,
          failureMessages,
        })),
        null,
        2,
      ),
    );
    console.log(
      "EXIT",
      result.status,
      "elapsedMs",
      Date.now() - start,
      title ?? suite,
    );
    return { exit: result.status, assertions };
  }
  function requirePass(result, minimum) {
    if (
      result.exit !== 0 ||
      result.assertions.length < minimum ||
      result.assertions.some((test) => test.status !== "passed")
    )
      throw new Error("Required PostgreSQL fixture failed or was skipped");
  }
  if (process.argv.includes("--backup-only")) {
    requirePass(
      fixture(suite, "backs up online, stores an encrypted verified copy"),
      1,
    );
  } else {
    requirePass(fixture(suite), 9);
    for (const title of [
      "runs each migration through the PostgreSQL transaction boundary",
      "optionally migrates a clean isolated PostgreSQL schema and preserves populated rows",
      "serializes concurrent clean PostgreSQL migration runners",
    ])
      requirePass(fixture("packages/db-cloud/src/index.test.ts", title), 1);
  }
  if (mutations) {
    const file = "packages/catalog/src/index.ts";
    const original = readFileSync(file, "utf8");
    const cases = [
      [
        "atomic scheduler lock",
        "SELECT singleton FROM pilot_transcription_scheduler WHERE singleton FOR UPDATE",
        "SELECT singleton FROM pilot_transcription_scheduler WHERE singleton",
        "admits exactly one remaining personOutstanding slot",
        /both admissions must wait on the durable scheduler row/,
      ],
      [
        "current submitter membership",
        "AND member.role IN ('owner', 'administrator', 'editor', 'researcher')",
        "AND member.role IN ('owner', 'administrator', 'editor', 'researcher', 'viewer')",
        "rotates across connections, preserves the lease and excludes ineligible work",
        /AssertionError/,
      ],
      [
        "current submitter enablement",
        "AND NOT submitter.admission_disabled",
        "AND true",
        "rotates across connections, preserves the lease and excludes ineligible work",
        /AssertionError/,
      ],
      [
        "local-only execution policy",
        "AND COALESCE(j.payload->'transcriptionExecutionPolicy'->>'execution', 'local') = 'local'",
        "AND true",
        "rotates across connections, preserves the lease and excludes ineligible work",
        /AssertionError/,
      ],
    ];
    for (const [name, before, after, title, expected] of cases) {
      const start =
        name === "atomic scheduler lock"
          ? original.indexOf("private async lockPilotScheduler(")
          : original.indexOf("const invitedPilotSubmission");
      const end =
        name === "atomic scheduler lock"
          ? original.indexOf("private async recordPilotAdmission", start)
          : original.indexOf("const pilotOperatorScope", start);
      const scope = original.slice(start, end);
      if (start < 0 || end < 0 || scope.split(before).length !== 2)
        throw new Error("Missing or ambiguous mutation anchor " + name);
      try {
        writeFileSync(
          file,
          original.slice(0, start) +
            scope.replace(before, after) +
            original.slice(end),
        );
        const result = fixture(suite, title);
        if (
          result.exit !== 1 ||
          result.assertions.length !== 1 ||
          result.assertions[0].status !== "failed" ||
          !result.assertions[0].failureMessages.some((message) =>
            expected.test(message),
          )
        )
          throw new Error("No expected assertion rejected mutation " + name);
        console.log("REJECTED", name);
      } finally {
        writeFileSync(file, original);
      }
      requirePass(fixture(suite, title), 1);
    }
    if (git("status", "--porcelain"))
      throw new Error("Mutation checkout was not restored");
  }
} finally {
  if (started || existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

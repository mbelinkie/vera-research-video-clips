// Explicit #348 acceptance checks, not part of ordinary application runtime.
// Run only in the managed, locked, disposable Linux validation checkout.
import { spawnSync } from "node:child_process";
import { randomBytes, randomInt } from "node:crypto";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(process.cwd());
function run(command, args, options = {}) {
  console.log("COMMAND", command, ...args);
  const result = spawnSync(command, args, {
    cwd: root,
    stdio: "inherit",
    timeout: 180_000,
    ...options,
  });
  console.log("EXIT", result.status);
  if (result.error || result.signal || result.status !== 0)
    throw new Error(
      `Command failed: ${command}, exit ${result.status}, ${result.error ?? result.signal ?? ""}`,
    );
}
function git(...args) {
  const result = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}
if (
  process.platform !== "linux" ||
  !root.startsWith("/tmp/") ||
  process.getuid() === 0 ||
  git("rev-parse", "--abbrev-ref", "HEAD") !== "HEAD" ||
  git("status", "--porcelain") ||
  !existsSync(join(root, "node_modules/.bin/vitest"))
) {
  throw new Error(
    "Require a clean detached disposable Linux checkout with locked dependencies and an unprivileged user",
  );
}
console.log("Candidate SHA", git("rev-parse", "HEAD"));

const temp = mkdtempSync(join(tmpdir(), "vera348-acceptance-"));
const vitest = join(root, "node_modules/.bin/vitest");
function executeTest(file, title, env = process.env) {
  const report = join(temp, "result.json");
  rmSync(report, { force: true });
  const args = [
    "run",
    "--maxWorkers=1",
    file,
    "-t",
    title,
    "--reporter=default",
    "--reporter=json",
    "--outputFile.json=" + report,
  ];
  console.log("COMMAND", vitest, ...args);
  const started = Date.now();
  const result = spawnSync(vitest, args, {
    cwd: root,
    env,
    stdio: "inherit",
    timeout: 180_000,
  });
  console.log("EXIT", result.status, "elapsedMs", Date.now() - started);
  if (result.error || result.signal || !existsSync(report)) {
    throw new Error("Test did not produce a terminal report");
  }
  const parsed = JSON.parse(readFileSync(report, "utf8"));
  const matches = parsed.testResults
    .flatMap((suite) => suite.assertionResults ?? [])
    .filter((test) => test.fullName.includes(title));
  if (matches.length !== 1)
    throw new Error("Expected exactly one named test in report");
  return { exit: result.status, test: matches[0] };
}

const catalog = "packages/catalog/src/index.ts";
const catalogTest = "packages/catalog/src/index.test.ts";
const settingTest =
  "authorizes per-project settings, persists evidence and replays before stale checks";
const automaticTest =
  "keeps automatic source captions policy buckets immutable across toggles, pause, and language requeue";
const api = "apps/cloud-api/src/app.ts";
const apiTest = "apps/cloud-api/src/app.test.ts";
const manualTest =
  "uses the versioned source captions setting for omitted manual batch policy and preserves explicit choices";
const migration =
  "packages/db-cloud/migrations/0071_project_source_captions.sql";
const migrationTest = "packages/db-cloud/src/index.test.ts";
const schemaTest =
  "migrates source captions defaults and preserves existing automatic policy buckets";

function replaceOnce(source, before, after) {
  const at = source.indexOf(before);
  if (at < 0 || source.indexOf(before, at + before.length) >= 0)
    throw new Error("Mutation anchor must occur exactly once: " + before);
  return source.slice(0, at) + after + source.slice(at + before.length);
}
function settingsEdit(source, edit) {
  const start = source.indexOf("  async updateProjectSourceCaptions(");
  const end = source.indexOf("  async getProjectLocalProcessingStatus(", start);
  if (start < 0 || end <= start) throw new Error("Settings region not found");
  return (
    source.slice(0, start) + edit(source.slice(start, end)) + source.slice(end)
  );
}
function checkMutation(label, path, edit, file, title) {
  const original = readFileSync(path, "utf8");
  const changed = edit(original);
  if (changed === original) throw new Error("Mutation made no change");
  console.log("MUTATION", label);
  try {
    writeFileSync(path, changed);
    const result = executeTest(file, title);
    if (
      result.exit !== 1 ||
      result.test.status !== "failed" ||
      !result.test.failureMessages?.length ||
      result.test.failureMessages.some((message) =>
        /timed out|timeout exceeded/i.test(message),
      )
    ) {
      throw new Error(
        "Mutation was not rejected by the named regression test: " + label,
      );
    }
    console.log("MUTATION REJECTED", label, result.test.failureMessages);
  } finally {
    writeFileSync(path, original);
    if (git("status", "--porcelain"))
      throw new Error("Mutation restore failed");
  }
}
function mutations() {
  const setting = (label, before, after) =>
    checkMutation(
      label,
      catalog,
      (source) =>
        settingsEdit(source, (region) => replaceOnce(region, before, after)),
      catalogTest,
      settingTest,
    );
  setting(
    "permission",
    'requirePermission(membership.rows[0]?.role, "manage_project");',
    'requirePermission(membership.rows[0]?.role, "read");',
  );
  setting(
    "stale version",
    "command.expectedVersion\n      ) {",
    "Number(locked.rows[0].source_captions_version)\n      ) {",
  );
  setting(
    "fingerprint",
    'previous.setting !== "source_captions" ||\n          previous.request_sha256 !== requestSha256',
    'previous.setting !== "source_captions"',
  );
  setting(
    "historical replay order",
    "if (previous) {",
    "if (previous && Number(locked.rows[0].source_captions_version) === command.expectedVersion) {",
  );
  setting(
    "tenant receipt scope",
    "WHERE project_id=$1 AND actor_id=$2 AND idempotency_key=$3",
    "WHERE $1::uuid IS NOT NULL AND actor_id=$2 AND idempotency_key=$3",
  );
  checkMutation(
    "request omission",
    "packages/contracts/src/index.ts",
    (source) =>
      replaceOnce(
        source,
        "sourcePolicy: BatchSourcePolicySchema.optional(),\n  inputs: BatchInputListSchema,",
        'sourcePolicy: BatchSourcePolicySchema.default("prefer-existing"),\n  inputs: BatchInputListSchema,',
      ),
    apiTest,
    manualTest,
  );
  checkMutation(
    "explicit override",
    api,
    (source) => replaceOnce(source, "      options.sourcePolicy ??\n", ""),
    apiTest,
    manualTest,
  );
  checkMutation(
    "automatic policy",
    catalog,
    (source) =>
      replaceOnce(
        source,
        '? "captions-then-generate"\n        : "force-generate",',
        '? "force-generate"\n        : "captions-then-generate",',
      ),
    catalogTest,
    automaticTest,
  );
  checkMutation(
    "automatic bucket",
    catalog,
    (source) =>
      replaceOnce(source, "AND source_policy = $2", "AND $2::text IS NOT NULL"),
    catalogTest,
    automaticTest,
  );
  checkMutation(
    "paired evidence",
    migration,
    (source) =>
      replaceOnce(
        source,
        "(source_captions_updated_by IS NULL AND source_captions_updated_at IS NULL)\n    OR\n    (source_captions_updated_by IS NOT NULL AND source_captions_updated_at IS NOT NULL)",
        "true",
      ),
    migrationTest,
    schemaTest,
  );
  checkMutation(
    "positive version",
    migration,
    (source) =>
      replaceOnce(
        source,
        "CHECK (source_captions_version > 0)",
        "CHECK (true)",
      ),
    migrationTest,
    schemaTest,
  );
  checkMutation(
    "bucket uniqueness",
    migration,
    (source) =>
      replaceOnce(
        source,
        "CREATE UNIQUE INDEX transcription_batches_one_project_local_policy",
        "CREATE INDEX transcription_batches_one_project_local_policy",
      ),
    migrationTest,
    schemaTest,
  );
  checkMutation(
    "receipt uniqueness",
    migration,
    (source) =>
      replaceOnce(
        source,
        ",\n  UNIQUE (project_id, actor_id, idempotency_key)",
        "",
      ),
    migrationTest,
    schemaTest,
  );
}
function postgres() {
  const version = readdirSync("/usr/lib/postgresql")
    .filter((name) => /^\d+$/.test(name))
    .sort((left, right) => Number(right) - Number(left))[0];
  if (!version) throw new Error("Local PostgreSQL binaries unavailable");
  const bin = (name) => join("/usr/lib/postgresql", version, "bin", name);
  const data = join(temp, "pgdata");
  const log = join(temp, "postgres.log");
  const password = randomBytes(24).toString("hex");
  const passwordFile = join(temp, "password");
  const port = randomInt(20000, 60000);
  const name = "vera50_test_source_captions_348";
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !key.startsWith("PG") && !key.startsWith("VERA50_TEST_PG_"),
    ),
  );
  writeFileSync(passwordFile, password + "\n", { mode: 0o600 });
  run(
    bin("initdb"),
    [
      "-D",
      data,
      "--no-locale",
      "--encoding=UTF8",
      "--username=vera_test",
      "--auth-local=trust",
      "--auth-host=scram-sha-256",
      "--pwfile=" + passwordFile,
    ],
    { env },
  );
  rmSync(passwordFile);
  let started = false;
  try {
    run(
      bin("pg_ctl"),
      [
        "-D",
        data,
        "-l",
        log,
        "-o",
        `-h 127.0.0.1 -p ${port} -k ${temp}`,
        "-w",
        "-t",
        "30",
        "start",
      ],
      { env },
    );
    started = true;
    run(
      bin("createdb"),
      ["-h", "127.0.0.1", "-p", String(port), "-U", "vera_test", "-w", name],
      { env: { ...env, PGPASSWORD: password } },
    );
    const result = executeTest(
      "packages/catalog/src/source-captions.postgres.integration.test.ts",
      "serializes settings writes and automatic bucket allocation across independent pools",
      {
        ...env,
        VERA50_TEST_PG_URL: `postgresql://vera_test:${password}@127.0.0.1:${port}/${name}`,
        VERA50_TEST_PG_ALLOW_SCHEMA_CREATE: "1",
      },
    );
    if (result.exit !== 0 || result.test.status !== "passed")
      throw new Error("Real PostgreSQL race did not pass");
    console.log("REAL POSTGRESQL RACE PASSED", version);
  } finally {
    if (started || existsSync(join(data, "postmaster.pid"))) {
      run(bin("pg_ctl"), ["-D", data, "-w", "-t", "30", "-m", "fast", "stop"], {
        env,
      });
    }
  }
}
try {
  if (process.argv[2] === "mutations") mutations();
  else if (process.argv[2] === "postgres") postgres();
  else throw new Error("Expected postgres or mutations");
} finally {
  if (!existsSync(join(temp, "pgdata", "postmaster.pid"))) {
    rmSync(temp, { recursive: true, force: true });
  } else {
    console.error(
      "Own PostgreSQL instance did not stop; retained private directory",
      temp,
    );
  }
  if (git("status", "--porcelain"))
    throw new Error("Acceptance checkout is not clean");
}

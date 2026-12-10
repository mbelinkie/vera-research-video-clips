// RS#280: explicitly requested real PostgreSQL acceptance, never a live DB.
// Run only in a managed Linux checkout as an unprivileged test user. Start a
// private disposable cluster rather than borrowing the pilot's database or
// requiring sudo from the validation worker.
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "pg";

if (process.platform !== "linux" || process.getuid?.() === 0)
  throw new Error(
    "Require unprivileged Linux disposable PostgreSQL acceptance",
  );
const scratch = await mkdtemp(join(tmpdir(), "vera280-postgres-"));
const data = join(scratch, "db");
const log = join(scratch, "postgres.log");
const password = randomBytes(24).toString("hex");
const passwordFile = join(scratch, "password");
const role = "vera_fixture";
const pgConfig = spawnSync("pg_config", ["--bindir"], { encoding: "utf8" });
if (pgConfig.status !== 0) throw new Error("PostgreSQL tools unavailable");
const bindir = pgConfig.stdout.trim();
function command(name, args) {
  const result = spawnSync(join(bindir, name), args, { stdio: "inherit" });
  if (result.status !== 0) throw new Error(name + " failed");
}
let started = false;
try {
  const probe = createServer();
  await new Promise((resolve, reject) => {
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", resolve);
  });
  const port = probe.address().port;
  await new Promise((resolve, reject) =>
    probe.close((error) => (error ? reject(error) : resolve())),
  );
  await writeFile(passwordFile, password + "\n", { mode: 0o600 });
  command("initdb", [
    "-D",
    data,
    "--no-locale",
    "-U",
    role,
    "--pwfile",
    passwordFile,
    "--auth-local=trust",
    "--auth-host=scram-sha-256",
  ]);
  command("pg_ctl", [
    "-D",
    data,
    "-l",
    log,
    "-o",
    `-h 127.0.0.1 -p ${port} -k ${scratch}`,
    "-w",
    "start",
  ]);
  started = true;
  const base = `postgres://${role}:${password}@127.0.0.1:${port}/`;
  const client = new Client({ connectionString: base + "postgres" });
  await client.connect();
  try {
    await client.query("CREATE DATABASE vera49_test_280_people");
    await client.query("CREATE DATABASE vera49_test_280_legacy");
  } finally {
    await client.end();
  }
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      "--no-cache",
      "--configLoader",
      "runner",
      "packages/catalog/src/membership.postgres.integration.test.ts",
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        VERA280_TEST_PG_URL: base + "vera49_test_280_people",
        VERA49_TEST_PG_URL: base + "vera49_test_280_legacy",
        VERA49_TEST_PG_ALLOW_SCHEMA_CREATE: "1",
      },
    },
  );
  if (result.status !== 0)
    throw new Error("Disposable PostgreSQL tests failed");
} finally {
  try {
    if (started) command("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

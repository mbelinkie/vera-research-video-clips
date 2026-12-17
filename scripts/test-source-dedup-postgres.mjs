// #479: synthetic native concurrency, never a configured database.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeAssertions } from "./native-postgres-verifier.mjs";
import { verifierEnv } from "./run-verifiers.mjs";

if (process.platform !== "linux" || process.getuid?.() === 0)
  throw new Error("Run on Linux as an unprivileged user");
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
const root = mkdtempSync(join(tmpdir(), "vera275-pg-"));
const data = join(root, "data");
const name = "vera275_test_" + randomBytes(8).toString("hex");
const env = verifierEnv();
const run = (command, args) =>
  execFileSync(join(bin, command), args, {
    stdio: "inherit",
    env,
    timeout: 60_000,
  });
let started = false;
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera275_admin",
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
    "vera275_admin",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    `CREATE ROLE vera275_fixture LOGIN NOSUPERUSER NOCREATEROLE PASSWORD '${password}'`,
    "-c",
    `CREATE DATABASE ${name} OWNER vera275_fixture`,
  ]);
  const file = "packages/catalog/src/source-dedup.postgres.integration.test.ts";
  const title =
    "native PG source identity is project-scoped across independent writers (#275 foundation)";
  runNativeAssertions(
    root,
    [file],
    {
      ...env,
      VERA275_TEST_PG_URL: `postgresql://vera275_fixture:${password}@127.0.0.1:${port}/${name}`,
      VERA275_TEST_PG_ALLOW_SCHEMA_CREATE: "1",
    },
    [{ file, title }],
  );
} finally {
  if (started || existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

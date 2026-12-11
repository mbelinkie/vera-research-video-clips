// Reproducible opt-in acceptance against a brand-new local PostgreSQL cluster.
// Run as an ordinary user; never uses any configured pilot database.
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdtempSync,
  rmSync,
  existsSync,
  readdirSync,
  readFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.getuid?.() === 0) throw new Error("Run as an unprivileged user");
const versions = existsSync("/usr/lib/postgresql")
  ? readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a))
  : [];
const bin =
  process.env.VERA_KEYWORD_SETTINGS_PG_BIN ??
  (versions[0] ? join("/usr/lib/postgresql", versions[0], "bin") : "");
if (!bin || !existsSync(join(bin, "initdb")))
  throw new Error(
    "Set VERA_KEYWORD_SETTINGS_PG_BIN to PostgreSQL's bin directory",
  );
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const root = mkdtempSync(join(tmpdir(), "vera331-pg-"));
const data = join(root, "data");
const env = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !key.startsWith("PG") && !key.startsWith("VERA50_TEST_PG_"),
  ),
);
const run = (command, args) =>
  execFileSync(join(bin, command), args, {
    stdio: "inherit",
    timeout: 60_000,
    env,
  });
let started = false;
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera_keyword_settings_test",
    "--auth=trust",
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
    "start",
  ]);
  started = true;
  run("createdb", [
    "-h",
    "127.0.0.1",
    "-p",
    String(port),
    "-U",
    "vera_keyword_settings_test",
    "vera50_test_keyword331",
  ]);
  const report = join(root, "result.json");
  const title =
    "serializes simultaneous cold migrations and verifies durable data using independent clients";
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      "packages/db-cloud/src/postgres.integration.test.ts",
      "-t",
      title,
      "--reporter=default",
      "--reporter=json",
      "--outputFile.json=" + report,
    ],
    {
      stdio: "inherit",
      timeout: 180_000,
      env: {
        ...env,
        VERA50_TEST_PG_URL: `postgresql://vera_keyword_settings_test@127.0.0.1:${port}/vera50_test_keyword331`,
        VERA50_TEST_PG_ALLOW_SCHEMA_CREATE: "1",
      },
    },
  );
  if (result.error || result.signal || result.status !== 0)
    throw new Error("Real PostgreSQL verification did not exit successfully");
  const tests = JSON.parse(readFileSync(report, "utf8"))
    .testResults.flatMap((suite) => suite.assertionResults ?? [])
    .filter((test) => test.fullName.includes(title));
  if (tests.length !== 1 || tests[0].status !== "passed")
    throw new Error("Expected an actual passing real PostgreSQL test");
  console.log("REAL POSTGRESQL KEYWORD INTEGRATION PASSED");
} finally {
  if (started || existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

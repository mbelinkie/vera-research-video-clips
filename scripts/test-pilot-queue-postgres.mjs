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
  run("psql", [
    "-h",
    "127.0.0.1",
    "-p",
    String(port),
    "-U",
    "vera277_admin",
    "-d",
    "postgres",
    "-v",
    "ON_ERROR_STOP=1",
    "-c",
    "CREATE ROLE vera277_fixture LOGIN CREATEDB NOSUPERUSER NOCREATEROLE",
  ]);
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      "tests/integration/pilot-host.postgres.test.ts",
      "--reporter=json",
      "--outputFile=" + join(root, "results.json"),
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        VERA53_TEST_PG_BIN: bin,
        VERA53_TEST_PG_ADMIN_URL: `postgresql://vera277_fixture@127.0.0.1:${port}/postgres`,
      },
    },
  );
  if (result.error) throw result.error;
  const report = JSON.parse(readFileSync(join(root, "results.json"), "utf8"));
  const assertions = report.testResults.flatMap(
    (file) => file.assertionResults ?? [],
  );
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
  if (
    assertions.length < 9 ||
    assertions.some((test) => test.status !== "passed")
  )
    throw new Error("Required PostgreSQL fixture failed or was skipped");
  process.exitCode = result.status ?? 1;
} finally {
  if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

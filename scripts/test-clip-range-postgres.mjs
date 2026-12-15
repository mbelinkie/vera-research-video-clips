// Reproducible opt-in acceptance against a brand-new local PostgreSQL cluster.
// Run as an ordinary user; never uses any configured pilot database.
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

if (process.getuid?.() === 0) throw new Error("Run as an unprivileged user");
const versions = existsSync("/usr/lib/postgresql")
  ? readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a))
  : [];
const bin =
  process.env.VERA_RANGE_PG_BIN ??
  (versions[0] ? join("/usr/lib/postgresql", versions[0], "bin") : "");
if (!bin || !existsSync(join(bin, "initdb")))
  throw new Error("Set VERA_RANGE_PG_BIN to PostgreSQL's bin directory");
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const root = mkdtempSync(join(tmpdir(), "vera121-pg-"));
const data = join(root, "data");
const run = (command, args) =>
  execFileSync(join(bin, command), args, { stdio: "inherit", timeout: 60_000 });
let started = false;
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera_range_test",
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
    "vera_range_test",
    "vera49_test_range_revision",
  ]);
  const result = spawnSync(
    process.execPath,
    [
      "node_modules/vitest/vitest.mjs",
      "run",
      "--maxWorkers=1",
      "packages/catalog/src/clip-range-revisions.postgres.integration.test.ts",
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        VERA49_TEST_PG_URL: `postgresql://vera_range_test@127.0.0.1:${port}/vera49_test_range_revision`,
        VERA49_TEST_PG_ALLOW_SCHEMA_CREATE: "1",
      },
    },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (started) run("pg_ctl", ["-D", data, "-m", "fast", "-w", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

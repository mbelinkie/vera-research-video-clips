// Reproducible opt-in acceptance against a brand-new local PostgreSQL cluster.
// Run as an ordinary user; never uses any configured pilot database.
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runNativeAssertions } from "./native-postgres-verifier.mjs";

if (process.getuid?.() === 0) throw new Error("Run as an unprivileged user");
const versions = existsSync("/usr/lib/postgresql")
  ? readdirSync("/usr/lib/postgresql").sort((a, b) => Number(b) - Number(a))
  : [];
const bin =
  process.env.VERA_EXPORT_PG_BIN ??
  (versions[0] ? join("/usr/lib/postgresql", versions[0], "bin") : "");
if (!bin || !existsSync(join(bin, "initdb")))
  throw new Error("Set VERA_EXPORT_PG_BIN to PostgreSQL's bin directory");
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const root = mkdtempSync(join(tmpdir(), "vera904-pg-"));
const data = join(root, "data");
const run = (command, args) =>
  execFileSync(join(bin, command), args, { stdio: "inherit", timeout: 60_000 });
let started = false;
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera_saved_page_test",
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
    "-t",
    "30",
    "start",
  ]);
  started = true;
  runNativeAssertions(
    root,
    ["tests/integration/saved-pages.postgres.test.ts"],
    {
      ...process.env,
      VERA904_TEST_PG_BIN: bin,
      VERA904_TEST_PG_ADMIN_URL: `postgresql://vera_saved_page_test@127.0.0.1:${port}/postgres`,
    },
    [
      {
        file: "tests/integration/saved-pages.postgres.test.ts",
        title: "adds the tables without changing a row saved before them",
      },
      {
        file: "tests/integration/saved-pages.postgres.test.ts",
        title:
          "saves once under competing writers and survives a lost commit answer and a dropped connection",
      },
      {
        file: "tests/integration/saved-pages.postgres.test.ts",
        title:
          "carries words and strips through export, backup and restore, and import",
      },
    ],
  );
} finally {
  if (started || existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

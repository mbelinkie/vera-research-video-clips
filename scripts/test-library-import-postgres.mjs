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
  process.env.VERA_LIBRARY_IMPORT_PG_BIN ??
  (versions[0] ? join("/usr/lib/postgresql", versions[0], "bin") : "");
if (!bin || !existsSync(join(bin, "initdb")))
  throw new Error(
    "Set VERA_LIBRARY_IMPORT_PG_BIN to PostgreSQL's bin directory",
  );
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const root = mkdtempSync(join(tmpdir(), "vera291-pg-"));
const data = join(root, "data");
const run = (command, args) =>
  execFileSync(join(bin, command), args, { stdio: "inherit", timeout: 60_000 });
let started = false;
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera_import_test",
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
    ["packages/catalog/src/library-import.postgres.integration.test.ts"],
    {
      ...Object.fromEntries(
        Object.entries(process.env).filter(
          ([key]) =>
            !key.startsWith("PG") && !key.startsWith("VERA291_TEST_PG_"),
        ),
      ),
      VERA291_TEST_PG_BIN: bin,
      VERA291_TEST_PG_ADMIN_URL: `postgresql://vera_import_test@127.0.0.1:${port}/postgres`,
    },
    [
      {
        file: "packages/catalog/src/library-import.postgres.integration.test.ts",
        title:
          "retains imported exact versions after origin deletion and native backup restore",
      },
      {
        file: "packages/catalog/src/library-import.postgres.integration.test.ts",
        title: "imports a clip while someone else attaches the same video",
      },
      {
        file: "packages/catalog/src/library-import.postgres.integration.test.ts",
        title:
          "RS#292 serializes concurrent multi-origin imports with reversed selection order and one durable receipt",
      },
    ],
  );
} finally {
  if (started || existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

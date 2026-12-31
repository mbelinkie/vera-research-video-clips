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
  process.env.VERA_PAID_POLICY_PG_BIN ??
  (versions[0] ? join("/usr/lib/postgresql", versions[0], "bin") : "");
if (!bin || !existsSync(join(bin, "initdb")))
  throw new Error("Set VERA_PAID_POLICY_PG_BIN to PostgreSQL's bin directory");
const server = createServer();
await new Promise((resolve, reject) => {
  server.once("error", reject);
  server.listen(0, "127.0.0.1", resolve);
});
const port = server.address().port;
await new Promise((resolve) => server.close(resolve));
const root = mkdtempSync(join(tmpdir(), "vera332-pg-"));
const data = join(root, "data");
const run = (command, args) =>
  execFileSync(join(bin, command), args, { stdio: "inherit", timeout: 60_000 });
let started = false;
const requestsFile = "packages/catalog/src/paid-service-requests.test.ts";
try {
  run("initdb", [
    "-D",
    data,
    "--username=vera_paid_policy_test",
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
  const env = {
    ...process.env,
    CLOUD_DATABASE_TEST_URL: `postgresql://vera_paid_policy_test@127.0.0.1:${port}/postgres`,
  };
  runNativeAssertions(
    root,
    [
      "packages/db-cloud/src/index.test.ts",
      "packages/catalog/src/paid-service-policy.test.ts",
      "packages/catalog/src/paid-service-limit.test.ts",
      "packages/catalog/src/rights-basis.postgres.integration.test.ts",
      "packages/catalog/src/project-authority.postgres.integration.test.ts",
      "-t",
      "paid service policies|paid-service CAS|serializes first and later saves|optionally migrates a clean isolated PostgreSQL|serializes concurrent clean PostgreSQL|monthly spend on independent PostgreSQL|rights basis on independent PostgreSQL|Administrator writes on independent PostgreSQL",
    ],
    env,
    [
      {
        file: "packages/db-cloud/src/index.test.ts",
        title:
          "optionally migrates a clean isolated PostgreSQL schema and preserves populated rows",
      },
      {
        file: "packages/db-cloud/src/index.test.ts",
        title: "serializes concurrent clean PostgreSQL migration runners",
      },
      {
        file: "packages/db-cloud/src/index.test.ts",
        title:
          "seeds paid service policies only for approved project Producers and preserves historical operations (embedded)",
      },
      {
        file: "packages/db-cloud/src/index.test.ts",
        title:
          "seeds paid service policies only for approved project Producers and preserves historical operations (postgres)",
      },
      {
        file: "packages/catalog/src/paid-service-policy.test.ts",
        title:
          "serializes first and later saves without touching other services",
      },
      {
        file: "packages/catalog/src/paid-service-limit.test.ts",
        title: "keeps both concurrent spend records for one project and month",
      },
      {
        file: "packages/catalog/src/rights-basis.postgres.integration.test.ts",
        title: "lets exactly one of two Producers confirm and change the basis",
      },
      {
        file: "packages/catalog/src/project-authority.postgres.integration.test.ts",
        title:
          "lets the Administrator change one project from two windows at once",
      },
    ],
  );
  runNativeAssertions(
    root,
    [requestsFile],
    env,
    [
      "lets one of two Producers decide at once",
      "gives the last of the limit to one of two approvals",
      "runs Start or revoke, never both",
      "runs Start or release, never both",
      "does not deadlock Start against ordinary batches in pilot mode",
      "makes one job from two Starts at once, and one operation from two workers",
      "leaves one job to pay for when Retry and two new Starts race",
    ].map((title) => ({ file: requestsFile, title })),
  );
} finally {
  if (started || existsSync(join(data, "postmaster.pid")))
    run("pg_ctl", ["-D", data, "-m", "fast", "-w", "-t", "30", "stop"]);
  rmSync(root, { recursive: true, force: true });
}

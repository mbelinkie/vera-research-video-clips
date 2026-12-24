// #287: what a clean install of a release pair looks like, from a throwaway
// PostgreSQL cluster with no real data. An update is approved against this, not
// against its own result.
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { Client } from "pg";
import {
  createPostgresCloudDatabase,
  runCloudMigrations,
} from "../../packages/db-cloud/src/index.ts";
import { startDisposablePostgres } from "./disposable-postgres.ts";
import type { SharedDatabaseIdentity } from "./shared-admission-fence.ts";
import { sharedReleaseDigests } from "./shared-backup-inventory.ts";
import type { SharedSettings } from "./shared-config.ts";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import { connectOperator } from "./shared-host.ts";
import { readClosedInventory } from "./shared-promotion.ts";
import {
  createSharedCandidateDatabase,
  grantCatalog,
  provisionSharedCatalog,
  provisionSharedRoles,
} from "./shared-provisioning.ts";
import {
  releaseMigrator,
  type ReleaseDigests,
  type ReleasePair,
} from "./shared-release.ts";

const run = promisify(execFile);
const safe = /^[a-z][a-z0-9_]{0,62}$/u;

export async function rehearseReleases(
  shared: SharedSettings,
  /** Holds initdb, pg_ctl, pg_dump and pg_restore of the real server's version. */
  bin: string,
  live: string,
  from: ReleasePair | undefined,
  to: ReleasePair,
): Promise<ReleaseDigests> {
  // The owner and the operator are named inside the privileges being compared.
  const operator = await connectOperator(shared, live);
  let owner: string;
  let major: number;
  try {
    const { rows } = await operator.query<{ owner: string; version: string }>(
      `SELECT pg_get_userbyid(datdba)::text AS owner,current_setting('server_version_num') AS version
       FROM pg_database WHERE datname=current_database()`,
    );
    owner = rows[0]!.owner;
    major = Math.floor(Number(rows[0]!.version) / 10_000);
  } finally {
    operator.release();
  }
  const { stdout } = await run(join(bin, "initdb"), ["--version"]);
  if (Number(/\s(\d+)/u.exec(stdout)?.[1]) !== major || !safe.test(owner))
    throw new Error(
      `The rehearsal needs PostgreSQL ${major} programs (initdb, pg_ctl) in PILOT_PG_BIN.`,
    );
  const password = randomBytes(24).toString("hex");
  const cluster = await startDisposablePostgres(shared.operatorLogin, {
    bin,
    password,
  });
  const work = await mkdtemp(join(tmpdir(), "vera-rehearse-"));
  const url = (user: string, database: string) =>
    `postgresql://${user}:${password}@127.0.0.1:${cluster.port}/${database}`;
  const connect = async (database: string) => {
    const client = new Client({
      connectionString: url(shared.operatorLogin, database),
    });
    await client.connect();
    return {
      query: client.query.bind(client) as DatabaseFenceConnection["query"],
      release: () => void client.end().catch(() => undefined),
      end: () => client.end(),
    };
  };
  const identity = async (db: DatabaseFenceConnection) =>
    (
      await db.query<SharedDatabaseIdentity>(
        `SELECT system_identifier::text AS "systemIdentifier",current_database()::text AS "databaseName",
           (SELECT oid::text FROM pg_database WHERE datname=current_database()) AS "databaseOid" FROM pg_control_system()`,
      )
    ).rows[0]!;
  const migrate = (roots: ReleasePair) =>
    releaseMigrator({
      ...roots,
      maintenanceUrl: (database) => url("vera_authority_maintenance", database),
    });
  const open: { end(): Promise<void> }[] = [];
  try {
    const admin = await connect("postgres");
    open.push(admin);
    if (owner !== shared.operatorLogin)
      await admin.query(`CREATE ROLE "${owner}" LOGIN`);
    const installed = "vera_shared_rehearsal";
    await admin.query(`CREATE DATABASE ${installed} OWNER "${owner}"`);
    const standalone = createPostgresCloudDatabase({
      connectionString: url(shared.operatorLogin, installed),
    });
    try {
      await runCloudMigrations(standalone);
    } finally {
      await standalone.close();
    }
    const db = await connect(installed);
    open.push(db);
    await provisionSharedRoles(db);
    await db.query(
      `ALTER ROLE vera_authority_maintenance PASSWORD '${password}'`,
    );
    await provisionSharedCatalog(db);
    await migrate(from ?? to)(await identity(db));
    await db.query("BEGIN");
    await grantCatalog(db);
    await db.query("COMMIT");
    const before = await readClosedInventory(db);
    if (!from) return sharedReleaseDigests(before);

    // The real copy was dumped and restored before its migrations run, which
    // renumbers columns. Do the same here before the new releases' migrations.
    const restored = "vera_shared_rehearsed";
    await createSharedCandidateDatabase(admin, restored, before.roleAcl, () =>
      connect(restored),
    );
    const env = {
      PATH: process.env.PATH,
      PGHOST: "127.0.0.1",
      PGPORT: String(cluster.port),
      PGUSER: shared.operatorLogin,
      PGPASSWORD: password,
    };
    const dump = join(work, "rehearsal.dump");
    await run(
      join(bin, "pg_dump"),
      [
        "--format=custom",
        "--schema=public",
        "--schema=stt_authoring",
        `--file=${dump}`,
        "--no-password",
        installed,
      ],
      { env },
    );
    await run(
      join(bin, "pg_restore"),
      ["--exit-on-error", "--no-password", `--dbname=${restored}`, dump],
      { env },
    );
    const copy = await connect(restored);
    open.push(copy);
    await migrate(to)(await identity(copy));
    await copy.query("BEGIN");
    await grantCatalog(copy);
    await copy.query("COMMIT");
    return sharedReleaseDigests(await readClosedInventory(copy));
  } finally {
    for (const connection of open.reverse())
      await connection.end().catch(() => undefined);
    cluster.stop();
    await rm(work, { recursive: true, force: true });
  }
}

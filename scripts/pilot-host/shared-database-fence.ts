// TL#1256: operator-only database fence. The caller must own the shared
// maintenance operation lock and have durably CLOSED host admission before
// calling this adapter. It never grants login/CONNECT or promotes a release.
import type {
  AdmissionFence,
  SharedDatabaseIdentity,
} from "./shared-admission-fence.ts";
import { fencedRoles, sharedMaintenanceRefusal } from "./shared-maintenance.ts";

type RoleName = (typeof fencedRoles)[number];
// A checked-out client, never a pool: BEGIN/COMMIT and identity queries
// must remain on the same physical operator session. Caller owns release.
export interface DatabaseFenceConnection {
  release(): void;
  query<Row extends Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
}
type IdentityRow = {
  databaseName: string;
  databaseOid: string;
  systemIdentifier: string;
  sessionUser: string;
  currentUser: string;
  operator: boolean;
};
type RoleRow = {
  name: RoleName;
  safe: boolean;
  isolated: boolean;
  canLogin: boolean;
  canConnect: boolean;
};
type BackendRow = {
  pid: number;
  databaseOid: string | null;
  role: RoleName;
};
export type VerifiedDatabaseFence = Readonly<{
  deployment: string;
  operation: string;
  epoch: number;
  database: SharedDatabaseIdentity;
  roles: readonly Readonly<{
    name: RoleName;
    canLogin: false;
    canConnect: false;
    backends: 0;
  }>[];
  preparedTransactions: 0;
}>;

const safeName = /^[a-z][a-z0-9_]{0,62}$/u;
const fail = sharedMaintenanceRefusal;
const exact = (actual: readonly string[], expected: readonly string[]) =>
  actual.length === expected.length &&
  new Set(actual).size === expected.length &&
  expected.every((item) => actual.includes(item));

async function assertOperatorTarget(
  db: DatabaseFenceConnection,
  closed: AdmissionFence,
  operatorLogin: string,
) {
  if (
    closed.mode !== "closed" ||
    !safeName.test(closed.database.databaseName) ||
    !safeName.test(operatorLogin) ||
    (fencedRoles as readonly string[]).includes(operatorLogin)
  )
    throw fail();
  // pg_control_system is available to this privileged operator, not runtime.
  // An exact cluster identifier and OID prevent same-name wrong-target fencing.
  const { rows } = await db.query<IdentityRow>(
    `SELECT pg_catalog.current_database() AS "databaseName", d.oid::text AS "databaseOid",
       c.system_identifier::text AS "systemIdentifier",
       session_user::text AS "sessionUser", current_user::text AS "currentUser",
       r.rolsuper AS operator
     FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
     JOIN pg_catalog.pg_roles r ON r.rolname=session_user
     WHERE d.datname=pg_catalog.current_database()`,
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.databaseName !== closed.database.databaseName ||
    row.databaseOid !== closed.database.databaseOid ||
    row.systemIdentifier !== closed.database.systemIdentifier ||
    row.sessionUser !== operatorLogin ||
    row.currentUser !== operatorLogin ||
    row.operator !== true
  )
    throw fail();
}

async function roles(db: DatabaseFenceConnection, closed: AdmissionFence) {
  const { rows } = await db.query<RoleRow>(
    `SELECT r.rolname AS name,
       NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR r.rolreplication OR
            r.rolbypassrls OR r.rolinherit OR d.datdba=r.oid) AS safe,
       NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
                   WHERE m.member=r.oid OR m.roleid=r.oid) AS isolated,
       r.rolcanlogin AS "canLogin",
       pg_catalog.has_database_privilege(r.oid,$1::oid,'CONNECT') AS "canConnect"
     FROM pg_catalog.pg_roles r CROSS JOIN pg_catalog.pg_database d
     WHERE d.oid=$1::oid AND r.rolname=ANY($2::text[])
     ORDER BY r.rolname`,
    [closed.database.databaseOid, [...fencedRoles]],
  );
  if (
    !exact(
      rows.map((r) => r.name),
      fencedRoles,
    ) ||
    rows.some(
      (r) =>
        r.safe !== true ||
        r.isolated !== true ||
        typeof r.canLogin !== "boolean" ||
        typeof r.canConnect !== "boolean",
    )
  )
    throw fail();
  return rows;
}
async function backends(db: DatabaseFenceConnection) {
  const { rows } = await db.query<BackendRow>(
    `SELECT pid, datid::text AS "databaseOid", usename AS role
     FROM pg_catalog.pg_stat_activity WHERE usename=ANY($1::text[])`,
    [[...fencedRoles]],
  );
  return rows;
}
async function prepared(db: DatabaseFenceConnection, closed: AdmissionFence) {
  const { rows } = await db.query<{ count: number }>(
    "SELECT count(*)::integer AS count FROM pg_catalog.pg_prepared_xacts WHERE database=$1",
    [closed.database.databaseName],
  );
  if (rows.length !== 1 || rows[0]?.count !== 0) throw fail();
}
async function checkRolesClosed(
  db: DatabaseFenceConnection,
  closed: AdmissionFence,
) {
  const inventory = await roles(db, closed);
  if (inventory.some((r) => r.canLogin || r.canConnect)) throw fail();
  return inventory;
}

/** Re-read rather than trust a caller-provided drain receipt. */
export async function verifySharedDatabaseClosed(
  db: DatabaseFenceConnection,
  closed: AdmissionFence,
  operatorLogin: string,
): Promise<VerifiedDatabaseFence> {
  await assertOperatorTarget(db, closed, operatorLogin);
  const inventory = await checkRolesClosed(db, closed);
  if ((await backends(db)).length !== 0) throw fail();
  await prepared(db, closed);
  return {
    deployment: closed.deployment,
    operation: closed.operation,
    epoch: closed.epoch,
    database: closed.database,
    roles: inventory.map((r) => ({
      name: r.name,
      canLogin: false,
      canConnect: false,
      backends: 0,
    })),
    preparedTransactions: 0,
  };
}

/** #1239: a copy taken while both services run. Exactly the named database, by
 * the operator, with every runtime login in the state an opening left it. */
export async function verifySharedDatabaseOpen(
  db: DatabaseFenceConnection,
  target: AdmissionFence,
  operatorLogin: string,
): Promise<void> {
  await assertOperatorTarget(db, target, operatorLogin);
  if ((await roles(db, target)).some((r) => !r.canLogin || !r.canConnect))
    throw fail();
}

/** Enable the three runtime logins on exactly one verified, closed database.
 * Trusted promotion only: the caller holds the closed gate, has recorded its
 * proof on both devices, and closes the database again on any failure. */
export async function openSharedDatabase(
  db: DatabaseFenceConnection,
  target: AdmissionFence,
  operatorLogin: string,
): Promise<void> {
  await verifySharedDatabaseClosed(db, target, operatorLogin);
  const names = fencedRoles.map((name) => `"${name}"`).join(", ");
  await db.query("BEGIN");
  try {
    await db.query(
      `GRANT CONNECT ON DATABASE "${target.database.databaseName}" TO ${names}`,
    );
    for (const name of fencedRoles)
      await db.query(`ALTER ROLE "${name}" LOGIN`);
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  if ((await roles(db, target)).some((r) => !r.canLogin || !r.canConnect))
    throw fail();
}

/** Call only after both service drain attempts. Roles are cluster-wide:
 * any session for these identities in another database refuses the operation.
 * The only termination query is scoped to the verified target OID and exact
 * dedicated roles. Existing prepared transactions are never resolved here. */
export async function closeSharedDatabase(
  db: DatabaseFenceConnection,
  closed: AdmissionFence,
  operatorLogin: string,
): Promise<VerifiedDatabaseFence> {
  await assertOperatorTarget(db, closed, operatorLogin);
  await roles(db, closed);
  if (
    (await backends(db)).some(
      (b) => b.databaseOid !== closed.database.databaseOid,
    )
  )
    throw fail();
  // One transactional privilege change, no best-effort partial reopen.
  await db.query("BEGIN");
  try {
    for (const name of fencedRoles)
      await db.query(`ALTER ROLE "${name}" NOLOGIN`);
    // PUBLIC CONNECT otherwise survives an explicit role-level REVOKE.
    await db.query(
      `REVOKE CONNECT ON DATABASE "${closed.database.databaseName}" FROM PUBLIC, ${fencedRoles.map((name) => `"${name}"`).join(", ")}`,
    );
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
  await assertOperatorTarget(db, closed, operatorLogin);
  await checkRolesClosed(db, closed);
  const remaining = await backends(db);
  if (remaining.some((b) => b.databaseOid !== closed.database.databaseOid))
    throw fail();
  if (remaining.length) {
    const { rows } = await db.query<{ pid: number; terminated: boolean }>(
      `SELECT pid,pg_catalog.pg_terminate_backend(pid,5000) AS terminated
       FROM pg_catalog.pg_stat_activity
       WHERE datid=$1::oid AND usename=ANY($2::text[])
         AND pid<>pg_catalog.pg_backend_pid()`,
      [closed.database.databaseOid, [...fencedRoles]],
    );
    if (rows.some((r) => r.terminated !== true)) throw fail();
  }
  return verifySharedDatabaseClosed(db, closed, operatorLogin);
}

// TL#1256: the one place that creates the nine shared principals, gives every
// catalog object its reviewed owner, and hands out privileges. Offline operator
// steps only: runtime logins stay NOLOGIN here and are enabled at a verified OPEN.
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import {
  readSharedGlobalInventory,
  sharedPrincipalNames,
} from "./shared-backup-inventory.ts";
import {
  fencedRoles,
  sharedMaintenanceRefusal as refuse,
} from "./shared-maintenance.ts";

const maintenance = "vera_authority_maintenance";
const catalogOwner = "vera_catalog_owner";
const catalogRuntime = "vera_catalog_runtime";
const authoringOwner = "vera_authoring_owner";
const authoringRuntime = "vera_authoring_runtime";
const lockOwner = "vera_catalog_lock_owner";
const stateOwner = "vera_authority_state_owner";
const broker = "vera_authority_journal_broker";
const owners = [catalogOwner, authoringOwner, lockOwner, stateOwner];
const safeName = /^[a-z][a-z0-9_]{0,62}$/u;
const quote = (name: string) => '"' + name.replaceAll('"', '""') + '"';

const stateTables = [
  "authoring_membership_clock",
  "authority_enforcement_state",
  "authority_journal_permits",
  "authority_journal_receipts",
];
const lockFunctions = [
  "lock_authoring_membership(uuid,uuid)",
  "lock_authoring_memberships(uuid,uuid[])",
];
const brokerFunctions = [
  "register_authority_permit(uuid,bigint,text,jsonb,bigint,timestamp with time zone)",
  "revoke_authority_permit(uuid,bigint)",
  "read_committed_authority_receipts(uuid,uuid,bigint,text,bigint,jsonb)",
];
const stateFunctions = [
  ...brokerFunctions,
  "guard_authority_permit()",
  "allocate_authoring_membership_generation()",
  "record_authority_receipt()",
  "check_authority_receipt_set()",
];

async function transaction(
  db: DatabaseFenceConnection,
  work: () => Promise<void>,
) {
  await db.query("BEGIN");
  try {
    await work();
    await db.query("COMMIT");
  } catch (error) {
    await db.query("ROLLBACK").catch(() => undefined);
    throw error;
  }
}

async function assertOperator(db: DatabaseFenceConnection) {
  const { rows } = await db.query<{ operator: boolean; database: string }>(
    `SELECT (r.rolsuper AND session_user=current_user) AS operator, current_database()::text AS database
     FROM pg_catalog.pg_roles r WHERE r.rolname=session_user`,
  );
  if (rows[0]?.operator !== true || !safeName.test(rows[0].database))
    throw refuse();
  return rows[0].database;
}

/** Create the principals on a cluster that has none of them. An existing
 * complete set is left alone; a partial set is a contradiction. Passwords are
 * never created, read or logged here: the operator sets the four logins. */
export async function provisionSharedRoles(
  db: DatabaseFenceConnection,
): Promise<"created" | "present"> {
  await assertOperator(db);
  const { rows } = await db.query<{ name: string }>(
    "SELECT rolname::text AS name FROM pg_catalog.pg_roles WHERE rolname=ANY($1::text[])",
    [sharedPrincipalNames],
  );
  if (rows.length === sharedPrincipalNames.length) return "present";
  if (rows.length) throw refuse();
  await transaction(db, async () => {
    for (const name of sharedPrincipalNames)
      await db.query(
        `CREATE ROLE ${quote(name)} NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS NOINHERIT ${name === maintenance ? "LOGIN" : "NOLOGIN"}`,
      );
    for (const owner of owners)
      await db.query(
        `GRANT ${quote(owner)} TO ${quote(maintenance)} WITH ADMIN FALSE, INHERIT FALSE, SET TRUE`,
      );
  });
  return "created";
}

type DatabaseSetting = { role: string; setconfig: string[] };

/** Per-database state that no dump carries: who may connect, per-role settings
 * and the default that a new function is not executable by everyone. */
async function provisionDatabaseAccess(
  db: DatabaseFenceConnection,
  database: string,
  settings: readonly DatabaseSetting[],
) {
  await db.query(
    `REVOKE ALL ON DATABASE ${quote(database)} FROM PUBLIC, ${sharedPrincipalNames.map(quote).join(", ")}`,
  );
  await db.query(
    `GRANT CONNECT ON DATABASE ${quote(database)} TO ${quote(maintenance)}`,
  );
  for (const owner of [catalogOwner, authoringOwner])
    await db.query(
      `ALTER DEFAULT PRIVILEGES FOR ROLE ${quote(owner)} REVOKE EXECUTE ON FUNCTIONS FROM PUBLIC`,
    );
  for (const { role, setconfig } of settings) {
    const target = role
      ? `ROLE ${quote(role)} IN DATABASE ${quote(database)}`
      : `DATABASE ${quote(database)}`;
    for (const entry of setconfig) {
      const at = entry.indexOf("=");
      const name = entry.slice(0, at);
      if (at < 1 || !/^[a-z_.]+$/u.test(name)) throw refuse();
      const { rows } = await db.query<{ value: string }>(
        "SELECT pg_catalog.quote_literal($1::text) AS value",
        [entry.slice(at + 1)],
      );
      await db.query(`ALTER ${target} SET ${name} TO ${rows[0]!.value}`);
    }
  }
}

/**
 * Give a standalone, already migrated catalog its shared owners and grants.
 * The runtime grants are derived once, here, from the tables that exist, and
 * then pinned: startup, backup and promotion all compare the exact result.
 */
export async function provisionSharedCatalog(
  db: DatabaseFenceConnection,
): Promise<void> {
  const database = await assertOperator(db);
  const { rows: logins } = await db.query<{ name: string }>(
    "SELECT rolname::text AS name FROM pg_catalog.pg_roles WHERE rolname=ANY($1::text[]) AND rolcanlogin",
    [[...fencedRoles]],
  );
  if (logins.length) throw refuse();
  await transaction(db, async () => {
    await provisionDatabaseAccess(db, database, []);
    await db.query(
      `CREATE SCHEMA IF NOT EXISTS stt_authoring AUTHORIZATION ${quote(authoringOwner)}`,
    );
    await db.query(
      `ALTER SCHEMA stt_authoring OWNER TO ${quote(authoringOwner)}`,
    );
    await db.query(`ALTER SCHEMA public OWNER TO ${quote(catalogOwner)}`);
    // Catalog objects belong to the catalog owner, except the protected
    // authority objects. Sequences owned by a column follow their table.
    const { rows: ownership } = await db.query<{ sql: string }>(
      `WITH o AS (
         SELECT c.oid,n.nspname,c.relname,c.relkind FROM pg_catalog.pg_class c
         JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
         WHERE n.nspname IN ('public','stt_authoring') AND (c.relkind IN ('r','p','v','m') OR (c.relkind='S' AND NOT EXISTS
           (SELECT 1 FROM pg_catalog.pg_depend d WHERE d.objid=c.oid AND d.classid='pg_class'::regclass AND d.deptype IN ('a','i'))))
       )
       SELECT format('ALTER %s %I.%I OWNER TO %I',
         CASE relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' ELSE 'TABLE' END,
         nspname,relname,CASE WHEN nspname='stt_authoring' THEN $1 WHEN relname=ANY($2::text[]) THEN $3 ELSE $4 END) AS sql FROM o
       UNION ALL
       SELECT format('ALTER FUNCTION %I.%I(%s) OWNER TO %I',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid),
         CASE WHEN n.nspname='stt_authoring' THEN $1 ELSE $4 END)
       FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
       WHERE n.nspname IN ('public','stt_authoring') AND p.prokind='f'
       UNION ALL
       SELECT format('ALTER TYPE %I.%I OWNER TO %I',n.nspname,t.typname,CASE WHEN n.nspname='stt_authoring' THEN $1 ELSE $4 END)
       FROM pg_catalog.pg_type t JOIN pg_catalog.pg_namespace n ON n.oid=t.typnamespace
       WHERE n.nspname IN ('public','stt_authoring') AND t.typtype IN ('e','d','r')`,
      [authoringOwner, stateTables, stateOwner, catalogOwner],
    );
    for (const { sql } of ownership) await db.query(sql);
    for (const signature of lockFunctions)
      await db.query(
        `ALTER FUNCTION public.${signature} OWNER TO ${quote(lockOwner)}`,
      );
    for (const signature of stateFunctions)
      await db.query(
        `ALTER FUNCTION public.${signature} OWNER TO ${quote(stateOwner)}`,
      );
    await grantCatalog(db);
  });
}

/** Reset every non-owner grant in the catalog schema, then grant the manifest.
 * Also used after an update's migrations, so a new table is never reachable
 * until this list has been re-derived and its digest approved. */
export async function grantCatalog(db: DatabaseFenceConnection): Promise<void> {
  const others = [
    "PUBLIC",
    ...[
      catalogRuntime,
      authoringRuntime,
      lockOwner,
      stateOwner,
      broker,
      "vera_authority_candidate",
      maintenance,
      authoringOwner,
    ].map(quote),
  ].join(", ");
  await db.query(`REVOKE ALL ON SCHEMA public FROM ${others}`);
  await db.query(
    `GRANT USAGE ON SCHEMA public TO ${[catalogRuntime, authoringRuntime, lockOwner, stateOwner, broker].map(quote).join(", ")}`,
  );
  // An owner keeps its own privileges, so exclude it from its own revoke.
  const { rows: objects } = await db.query<{
    name: string;
    kind: string;
    owner: string;
  }>(
    `SELECT c.relname::text AS name,c.relkind::text AS kind,pg_catalog.pg_get_userbyid(c.relowner)::text AS owner
     FROM pg_catalog.pg_class c WHERE c.relnamespace='public'::regnamespace AND c.relkind IN ('r','p','v','m','S') ORDER BY 1`,
  );
  const list = (owner: string) =>
    others
      .split(", ")
      .filter((name) => name !== quote(owner))
      .join(", ");
  for (const { name, kind, owner } of objects) {
    const object = `${kind === "S" ? "SEQUENCE" : "TABLE"} public.${quote(name)}`;
    await db.query(`REVOKE ALL ON ${object} FROM ${list(owner)}`);
    if (owner === stateOwner) continue;
    if (owner !== catalogOwner) throw refuse();
    const grant =
      kind === "S"
        ? "USAGE, SELECT"
        : kind === "v" || kind === "m" || name === "schema_migrations"
          ? "SELECT"
          : "SELECT, INSERT, UPDATE, DELETE";
    await db.query(`GRANT ${grant} ON ${object} TO ${quote(catalogRuntime)}`);
  }
  const { rows: functions } = await db.query<{
    signature: string;
    owner: string;
    trigger: boolean;
  }>(
    `SELECT format('public.%I(%s)',p.proname,pg_get_function_identity_arguments(p.oid)) AS signature,
       pg_catalog.pg_get_userbyid(p.proowner)::text AS owner,p.prorettype='pg_catalog.trigger'::regtype AS trigger
     FROM pg_catalog.pg_proc p WHERE p.pronamespace='public'::regnamespace AND p.prokind='f'`,
  );
  for (const { signature, owner, trigger } of functions) {
    await db.query(`REVOKE ALL ON FUNCTION ${signature} FROM ${list(owner)}`);
    // Triggers fire without EXECUTE; the protected functions are listed below.
    if (owner === catalogOwner && !trigger)
      await db.query(
        `GRANT EXECUTE ON FUNCTION ${signature} TO ${quote(catalogRuntime)}`,
      );
  }
  await db.query(`
    GRANT SELECT (id, admission_disabled, admission_generation, handle, display_name) ON public.users TO ${authoringRuntime};
    GRANT SELECT (id) ON public.projects TO ${authoringRuntime}, ${lockOwner}, ${stateOwner};
    -- The project's one name (#286). Authoring reads it here and keeps no copy.
    GRANT SELECT (name, version) ON public.projects TO ${authoringRuntime};
    -- Archived or deleted (#286): Authoring refuses edits, and the journal's own
    -- check ties an owner's removal to a closed project.
    GRANT SELECT (state) ON public.projects TO ${authoringRuntime}, ${stateOwner};
    GRANT SELECT (project_id, user_id, role, version) ON public.project_members TO ${authoringRuntime};
    GRANT SELECT (id, admission_disabled, admission_generation), UPDATE (id) ON public.users TO ${lockOwner};
    GRANT SELECT (project_id, user_id, role, version), UPDATE (user_id) ON public.project_members TO ${lockOwner};
    GRANT SELECT (id) ON public.users TO ${stateOwner};
    GRANT SELECT (project_id, user_id, last_version), INSERT (project_id, user_id, last_version), UPDATE (last_version)
      ON public.revoked_project_member_versions TO ${stateOwner}`);
  for (const signature of lockFunctions)
    await db.query(
      `GRANT EXECUTE ON FUNCTION public.${signature} TO ${quote(authoringRuntime)}`,
    );
  for (const signature of brokerFunctions)
    await db.query(
      `GRANT EXECUTE ON FUNCTION public.${signature} TO ${quote(broker)}`,
    );
}

export type SharedGlobalInventory = Awaited<
  ReturnType<typeof readSharedGlobalInventory>
>;

/**
 * Create an empty, closed database for a restore and give it the per-database
 * settings recorded in the backup, which pg_restore cannot. The caller then
 * compares the whole result with that backup. Refuses an existing name; a
 * half-made database is dropped only because this call created it.
 */
export async function createSharedCandidateDatabase(
  operator: DatabaseFenceConnection,
  name: string,
  recorded: Pick<SharedGlobalInventory, "database" | "databaseSettings">,
  connectCandidate: () => Promise<DatabaseFenceConnection>,
): Promise<void> {
  await assertOperator(operator);
  const owner = recorded.database[0]?.owner;
  if (
    !/^(?:vera_shared|vera50_test)_[a-z0-9_]{1,40}$/u.test(name) ||
    typeof owner !== "string"
  )
    throw refuse();
  // Not "IF NOT EXISTS": someone else's database is never reused.
  await operator.query(
    `CREATE DATABASE ${quote(name)} OWNER ${quote(owner)} TEMPLATE template0`,
  );
  try {
    const db = await connectCandidate();
    try {
      if ((await assertOperator(db)) !== name) throw refuse();
      await transaction(db, async () => {
        // The dump recreates public with its recorded owner and privileges.
        await db.query("DROP SCHEMA public");
        await provisionDatabaseAccess(
          db,
          name,
          recorded.databaseSettings.map((row) => ({
            role: String(row.role),
            setconfig: row.setconfig as string[],
          })),
        );
      });
    } finally {
      db.release();
    }
  } catch (error) {
    await operator.query(`DROP DATABASE ${quote(name)}`).catch(() => undefined);
    throw error;
  }
}

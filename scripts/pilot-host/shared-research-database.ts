// Restricted shared Research runtime. Standalone migration/backup paths must
// never call this adapter; the host must acquire its startup lease first.
import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import {
  PostgresCloudDatabase,
  type CloudQueryRow,
  type PostgresClient,
  type PostgresPool,
} from "@research-video/db-cloud";
import type { SharedDatabaseIdentity } from "./shared-admission-fence.ts";
import { SharedAdmissionRefusal } from "./shared-admission-fence.ts";

type PhysicalClient = {
  query<Row extends CloudQueryRow>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
  release(destroy?: boolean): void;
};
type PhysicalPool = {
  connect(): Promise<PhysicalClient>;
  end(): Promise<void>;
};

const runtimeRole = "vera_catalog_runtime";
type Attestation = {
  db: string;
  login: string;
  role: string;
  oid: string;
  systemIdentifier: string;
  safe: boolean;
};
async function attest(
  client: PhysicalClient,
  identity: SharedDatabaseIdentity,
) {
  await client.query("SET search_path TO pg_catalog, public, pg_temp");
  const { rows } = await client.query<Attestation>(
    `SELECT d.datname::text AS db,session_user::text AS login,current_user::text AS role,
      d.oid::text AS oid,c.system_identifier::text AS "systemIdentifier",
      (r.rolcanlogin AND NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR
         r.rolreplication OR r.rolbypassrls OR r.rolinherit OR d.datdba=r.oid)
       AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_auth_members m
                       WHERE m.member=r.oid OR m.roleid=r.oid)
       AND pg_catalog.has_database_privilege(d.oid,'CONNECT')
       AND NOT pg_catalog.has_database_privilege(d.oid,'CREATE,TEMP')
       AND pg_catalog.has_schema_privilege('public','USAGE')
       AND NOT pg_catalog.has_schema_privilege('public','CREATE')
       AND EXISTS (SELECT 1 FROM pg_catalog.pg_namespace n
                   WHERE n.nspname='stt_authoring' AND
                   NOT pg_catalog.has_schema_privilege(n.oid,'USAGE,CREATE'))
       AND NOT EXISTS (
         SELECT 1 FROM pg_catalog.pg_class t JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
         WHERE n.nspname='stt_authoring' AND t.relkind IN ('r','p','v','m','f')
           AND (pg_catalog.has_table_privilege(t.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
                OR pg_catalog.has_any_column_privilege(t.oid,'SELECT,INSERT,UPDATE,REFERENCES'))
       )) AS safe
      FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
      JOIN pg_catalog.pg_roles r ON r.rolname=session_user
      WHERE d.datname=pg_catalog.current_database()`,
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.db !== identity.databaseName ||
    row.oid !== identity.databaseOid ||
    row.systemIdentifier !== identity.systemIdentifier ||
    row.login !== runtimeRole ||
    row.role !== runtimeRole ||
    row.safe !== true
  )
    throw new SharedAdmissionRefusal();
}

/** Both pool queries and transactions are routed through an attested checkout.
 * Reject and destroy the connection on an identity/role/ACL mismatch or any
 * uncertain query; never fall back to a less restricted connection. */
export function sharedResearchPool(
  pool: PhysicalPool,
  identity: SharedDatabaseIdentity,
): PostgresPool {
  const connect = async (): Promise<PostgresClient> => {
    const physical = await pool.connect();
    try {
      await attest(physical, identity);
    } catch (error) {
      physical.release(true);
      throw error;
    }
    let failed = false;
    return {
      async query<Row extends CloudQueryRow>(
        sql: string,
        values?: readonly unknown[],
      ) {
        try {
          return await physical.query<Row>(
            sql,
            values ? [...values] : undefined,
          );
        } catch (error) {
          failed = true;
          throw error;
        }
      },
      release: () => physical.release(failed),
    };
  };
  return {
    connect,
    async query<Row extends CloudQueryRow>(
      sql: string,
      values?: readonly unknown[],
    ) {
      const client = await connect();
      try {
        return await client.query<Row>(sql, values);
      } finally {
        client.release();
      }
    },
    end: () => pool.end(),
  };
}

/** No DDL, repair or grant in runtime. Require exact migration receipts and
 * protected state/permit ACL denial. Full operator ACL/digest/enforcement
 * proof is an additional prerequisite for opening the external fence. */
export async function verifySharedResearchStartup(
  db: PostgresCloudDatabase,
): Promise<void> {
  const files = (
    await readdir(
      fileURLToPath(
        new URL("../../packages/db-cloud/migrations", import.meta.url),
      ),
    )
  )
    .filter((name) => /^\d+_.+\.sql$/u.test(name))
    .sort()
    .map((name) => name.slice(0, -4));
  const { rows } = await db.query<{ version: string }>(
    "SELECT version FROM public.schema_migrations ORDER BY version",
  );
  if (
    files.length === 0 ||
    JSON.stringify(rows.map((r) => r.version)) !== JSON.stringify(files)
  )
    throw new SharedAdmissionRefusal();
  const result = await db.query<{ safe: boolean }>(
    `SELECT (
      (SELECT count(*) FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relname IN ('authority_enforcement_state','authority_journal_permits','authority_journal_receipts')
        AND pg_catalog.pg_get_userbyid(c.relowner)='vera_authority_state_owner'
        AND NOT pg_catalog.has_table_privilege(c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER')
        AND NOT pg_catalog.has_any_column_privilege(c.oid,'SELECT,INSERT,UPDATE,REFERENCES'))=3
      AND NOT pg_catalog.has_function_privilege('public.register_authority_permit(uuid,bigint,text,jsonb,bigint,timestamptz)','EXECUTE')
      AND NOT pg_catalog.has_function_privilege('public.revoke_authority_permit(uuid,bigint)','EXECUTE')
      AND NOT pg_catalog.has_function_privilege('public.read_committed_authority_receipts(uuid,uuid,bigint,text,bigint,jsonb)','EXECUTE')
      ) AS safe`,
  );
  if (result.rows.length !== 1 || result.rows[0]?.safe !== true)
    throw new SharedAdmissionRefusal();
}

export function createSharedResearchDatabase(
  connectionString: string,
  identity: SharedDatabaseIdentity,
  onIdleError: () => void,
): PostgresCloudDatabase {
  const pool = new Pool({
    connectionString,
    ssl: false,
    max: 8,
    connectionTimeoutMillis: 5000,
    idleTimeoutMillis: 10000,
    application_name: "vera-research-shared",
  });
  pool.on("error", onIdleError);
  return new PostgresCloudDatabase(sharedResearchPool(pool, identity));
}

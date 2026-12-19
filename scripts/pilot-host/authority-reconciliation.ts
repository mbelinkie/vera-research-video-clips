// TL#1256: pre-restore original database recovery. A lost/absent receipt is
// intentionally NOT an abort. No database changes or promotion occur here.
import { AuthorityJournal } from "./authority-journal.ts";
import { assertExactReceipt, type ReceiptKey } from "./authority-receipts.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
} from "./shared-admission-fence.ts";
import {
  verifySharedDatabaseClosed,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import { sharedMaintenanceRefusal } from "./shared-maintenance.ts";

const maintenanceLogin = "vera_authority_maintenance";
const stateOwner = "vera_authority_state_owner";

type MaintenanceConnection = Omit<DatabaseFenceConnection, "release"> & {
  release(destroy?: boolean): void;
};

/** No protected receipt reads on the superuser control connection. The
 * maintenance connection must independently attest its physical target and
 * authenticated login, then temporarily assume the reviewed state owner.
 * On any uncertain statement/commit, discard the connection. */
async function readOriginalReceipt(
  connect: () => Promise<MaintenanceConnection>,
  closed: AdmissionFence,
  key: ReceiptKey,
): Promise<unknown> {
  const db = await connect();
  let committed = false;
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED READ ONLY");
    await db.query("SET LOCAL statement_timeout = '5s'");
    await db.query("SET LOCAL lock_timeout = '2s'");
    await db.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
    const { rows: identity } = await db.query<{
      login: string;
      role: string;
      name: string;
      oid: string;
      systemIdentifier: string;
      safe: boolean;
    }>(`SELECT session_user::text AS login,current_user::text AS role,
        d.datname::text AS name,d.oid::text AS oid,
        c.system_identifier::text AS "systemIdentifier",
        NOT (r.rolsuper OR r.rolcreatedb OR r.rolcreaterole OR
          r.rolreplication OR r.rolbypassrls OR r.rolinherit OR
          d.datdba=r.oid) AS safe
      FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
      JOIN pg_catalog.pg_roles r ON r.rolname=session_user
      WHERE d.datname=pg_catalog.current_database()`);
    const i = identity[0];
    if (
      identity.length !== 1 ||
      !i ||
      i.login !== maintenanceLogin ||
      i.role !== maintenanceLogin ||
      i.name !== closed.database.databaseName ||
      i.oid !== closed.database.databaseOid ||
      i.systemIdentifier !== closed.database.systemIdentifier ||
      i.safe !== true
    )
      throw sharedMaintenanceRefusal();
    await db.query(`SET LOCAL ROLE "${stateOwner}"`);
    const { rows: roles } = await db.query<{ login: string; role: string }>(
      "SELECT session_user::text AS login,current_user::text AS role",
    );
    if (
      roles.length !== 1 ||
      roles[0]?.login !== maintenanceLogin ||
      roles[0].role !== stateOwner
    )
      throw sharedMaintenanceRefusal();
    const { rows: enforcement } = await db.query<{
      enabled: boolean;
      deployment: string;
      epoch: string;
    }>(`SELECT enabled,deployment::text,epoch::text
        FROM public.authority_enforcement_state WHERE singleton`);
    if (
      enforcement.length !== 1 ||
      enforcement[0]?.enabled !== true ||
      enforcement[0].deployment !== key.deployment ||
      enforcement[0].epoch !== String(key.epoch)
    )
      throw sharedMaintenanceRefusal();
    const { rows } = await db.query<{ proof: unknown }>(
      "SELECT public.read_committed_authority_receipts($1,$2,$3,$4,$5,$6) AS proof",
      [
        key.op,
        key.deployment,
        key.sequence,
        key.hash,
        key.epoch,
        JSON.stringify(key.actions),
      ],
    );
    if (rows.length !== 1) throw sharedMaintenanceRefusal();
    await db.query("COMMIT");
    committed = true;
    return rows[0]?.proof;
  } finally {
    db.release(!committed);
  }
}

/** The maintenance owner must invoke this on the original database BEFORE
 * any restore or replacement, with separate operator and maintenance sessions. The
 * durable closed fence and the database control proof must match that exact
 * cluster and database. A receipt read after restore cannot prove abort. */
export async function reconcilePendingCommittedAuthority(input: {
  gate: SharedAdmissionGate;
  closed: AdmissionFence;
  journal: AuthorityJournal;
  original: DatabaseFenceConnection;
  operatorLogin: string;
  connectMaintenance: () => Promise<MaintenanceConnection>;
}): Promise<{ reconciled: string | null }> {
  const { gate, closed, journal, original, operatorLogin, connectMaintenance } =
    input;
  return gate.withDrainedFence(closed, async () => {
    await verifySharedDatabaseClosed(original, closed, operatorLogin);
    const before = await journal.verify();
    if (before.deployment !== closed.deployment || before.pending.size > 1)
      throw sharedMaintenanceRefusal();
    if (before.pending.size === 0) return { reconciled: null };
    const last = before.records.at(-1)?.action;
    // No reconstructed keys or inferred older operation hashes. A pending
    // exact intent must be the authenticated head and in the preceding epoch.
    if (
      last?.kind !== "intent" ||
      last.denial.kind !== "exact-actions" ||
      last.denial.epoch !== closed.epoch - 1 ||
      !before.pending.has(last.op)
    )
      throw sharedMaintenanceRefusal();
    const key: ReceiptKey = {
      op: last.op,
      deployment: before.deployment,
      sequence: before.sequence,
      hash: before.head,
      epoch: last.denial.epoch,
      actions: last.denial.actions,
    };
    const proof = await readOriginalReceipt(connectMaintenance, closed, key);
    assertExactReceipt(proof, key, before.ceiling);
    // Re-read actual role/backend evidence and journal head before anchoring.
    await verifySharedDatabaseClosed(original, closed, operatorLogin);
    const current = await journal.verify();
    if (current.head !== before.head || current.sequence !== before.sequence)
      throw sharedMaintenanceRefusal();
    await journal.append({ kind: "receipt-committed", op: key.op, proof });
    const after = await journal.verify();
    if (
      after.pending.size !== 0 ||
      after.records.at(-1)?.action.kind !== "receipt-committed"
    )
      throw sharedMaintenanceRefusal();
    return { reconciled: key.op };
  });
}

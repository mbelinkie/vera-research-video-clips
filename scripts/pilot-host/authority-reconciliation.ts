// TL#1256: pre-restore original database recovery. A lost/absent receipt is
// intentionally NOT an abort. Only an exact unused permit may be revoked. No promotion.
import { isDeepStrictEqual } from "node:util";
import {
  AuthorityJournal,
  type AuthenticatedBaseline,
  planDenialReplay,
  type JournalCheckpoint,
  type VerifiedJournal,
} from "./authority-journal.ts";
import {
  assertExactReceipt,
  assertExactAbortProof,
  type AuthorityAbortProof,
  type ExactAuthorityAction,
  type ReceiptKey,
} from "./authority-receipts.ts";
import {
  SharedAdmissionGate,
  type AdmissionFence,
} from "./shared-admission-fence.ts";
import {
  verifySharedDatabaseClosed,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import { sharedMaintenanceRefusal } from "./shared-maintenance.ts";

import {
  assertCanonicalBaseline,
  readCanonicalAuthority,
  type CanonicalAuthority,
} from "./shared-canonical-baseline.ts";

const maintenanceLogin = "vera_authority_maintenance";
const stateOwner = "vera_authority_state_owner";
const catalogOwner = "vera_catalog_owner";

type MaintenanceConnection = Omit<DatabaseFenceConnection, "release"> & {
  release(destroy?: boolean): void;
};

async function attestMaintenance(
  db: MaintenanceConnection,
  closed: AdmissionFence,
  key: Pick<ReceiptKey, "deployment" | "epoch">,
) {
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
    // An interrupted opening may already have moved the database to this
    // closed epoch. No writer can have used it: the gate never opened.
    ![key.epoch, closed.epoch].map(String).includes(enforcement[0].epoch)
  )
    throw sharedMaintenanceRefusal();
}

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
    await attestMaintenance(db, closed, key);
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

/** This transaction uses the reviewed maintenance SET ROLE path, not new
 * runtime grants. A missing permit, consumed permit, failed revoke, mismatched
 * tuple or changed canonical state is never abort proof. An already revoked
 * exact unused permit supports recovery after a crash between SQL and anchor. */
async function proveOriginalAbort(
  connect: () => Promise<MaintenanceConnection>,
  closed: AdmissionFence,
  key: ReceiptKey,
): Promise<AuthorityAbortProof> {
  const db = await connect();
  let committed = false;
  try {
    await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await attestMaintenance(db, closed, key);
    const permit = async () => {
      const { rows } = await db.query<{
        state: string;
        writerXid: string | null;
        receiptCount: number;
      }>(
        `SELECT p.state,p.writer_xid::text AS "writerXid",
           (SELECT count(*)::integer FROM public.authority_journal_receipts r WHERE r.op=p.op) AS "receiptCount"
         FROM public.authority_journal_permits p
         WHERE p.op=$1 AND p.deployment=$2 AND p.anchored_sequence=$3
           AND p.anchored_hash=$4 AND p.epoch=$5 AND p.actions=$6::jsonb
         FOR UPDATE OF p NOWAIT`,
        [
          key.op,
          key.deployment,
          key.sequence,
          key.hash,
          key.epoch,
          JSON.stringify(key.actions),
        ],
      );
      const row = rows[0];
      if (
        rows.length !== 1 ||
        !row ||
        row.writerXid !== null ||
        row.receiptCount !== 0 ||
        !["pending", "aborted"].includes(row.state)
      )
        throw sharedMaintenanceRefusal();
      return row;
    };
    const before = await permit();
    if (before.state === "pending") {
      await db.query(
        "SELECT pg_catalog.set_config('vera.authority_deployment',$1,true)",
        [key.deployment],
      );
      const { rows } = await db.query<{ revoked: boolean }>(
        "SELECT public.revoke_authority_permit($1,$2) AS revoked",
        [key.op, key.epoch],
      );
      if (rows.length !== 1 || rows[0]?.revoked !== true)
        throw sharedMaintenanceRefusal();
    }
    if ((await permit()).state !== "aborted") throw sharedMaintenanceRefusal();
    // Only the catalog owner can read canonical before-values. The state
    // owner deliberately has no ordinary catalog table grants.
    await db.query(`SET LOCAL ROLE "${catalogOwner}"`);
    const { rows: roles } = await db.query<{ login: string; role: string }>(
      "SELECT session_user::text AS login,current_user::text AS role",
    );
    if (
      roles.length !== 1 ||
      roles[0]?.login !== maintenanceLogin ||
      roles[0].role !== catalogOwner
    )
      throw sharedMaintenanceRefusal();
    const { rows: states } = await db.query<{ unchanged: boolean }>(
      `SELECT NOT EXISTS (
        SELECT 1 FROM pg_catalog.jsonb_array_elements($1::jsonb) AS x(a)
        WHERE CASE WHEN a->>'kind' IN ('member-remove','member-role') THEN NOT EXISTS (
          SELECT 1 FROM public.project_members m
          LEFT JOIN public.revoked_project_member_versions t
            ON t.project_id=m.project_id AND t.user_id=m.user_id
          WHERE m.project_id=(a->>'project')::uuid AND m.user_id=(a->>'user')::uuid
            AND m.role=a->>'priorRole' AND m.version=(a->>'generation')::integer
            AND (t.last_version IS NULL OR t.last_version<m.version)
        ) ELSE NOT EXISTS (
          SELECT 1 FROM public.users u WHERE u.id=(a->>'user')::uuid
            AND u.admission_generation=(a->>'generation')::bigint
            AND u.admission_disabled=(a->>'priorDisabled')::boolean
        ) END
      ) AS unchanged`,
      [JSON.stringify(key.actions)],
    );
    if (states.length !== 1 || states[0]?.unchanged !== true)
      throw sharedMaintenanceRefusal();
    await db.query("COMMIT");
    committed = true;
    const proof: AuthorityAbortProof = {
      ...key,
      database: closed.database,
      fenceOperation: closed.operation,
      fenceEpoch: closed.epoch,
      state: "aborted",
      writerXid: null,
      receiptCount: 0,
      beforeStateVerified: true,
    };
    assertExactAbortProof(proof, key);
    return proof;
  } finally {
    db.release(!committed);
  }
}

/** The maintenance owner must invoke this on the original database BEFORE
 * any restore or replacement, with separate operator and maintenance sessions. The
 * durable closed fence and the database control proof must match that exact
 * cluster and database. A receipt read after restore cannot prove abort. */
export type ReconciliationInput = {
  gate: SharedAdmissionGate;
  closed: AdmissionFence;
  journal: AuthorityJournal;
  original: DatabaseFenceConnection;
  operatorLogin: string;
  connectMaintenance: () => Promise<MaintenanceConnection>;
};
async function reconcilePending(
  input: ReconciliationInput,
  allowProvenAbort: boolean,
  heldToken?: symbol,
): Promise<{ reconciled: string | null }> {
  const { gate, closed, journal, original, operatorLogin, connectMaintenance } =
    input;
  const reconcile = async (token: symbol) => {
    await gate.assertHeldDrain(closed, token);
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
    let outcome: import("./authority-journal.ts").JournalAction;
    if (proof === null && allowProvenAbort) {
      const abort = await proveOriginalAbort(connectMaintenance, closed, key);
      outcome = { kind: "receipt-aborted", op: key.op, proof: abort };
    } else {
      assertExactReceipt(proof, key, before.ceiling);
      outcome = { kind: "receipt-committed", op: key.op, proof };
    }
    // Re-read actual role/backend evidence and journal head before anchoring.
    await verifySharedDatabaseClosed(original, closed, operatorLogin);
    const current = await journal.verify();
    if (current.head !== before.head || current.sequence !== before.sequence)
      throw sharedMaintenanceRefusal();
    await gate.assertHeldDrain(closed, token);
    await journal.append(outcome);
    const after = await journal.verify();
    if (
      after.pending.size !== 0 ||
      after.records.at(-1)?.action.kind !== outcome.kind
    )
      throw sharedMaintenanceRefusal();
    return { reconciled: key.op };
  };
  return heldToken === undefined
    ? gate.withDrainedFence(closed, reconcile)
    : reconcile(heldToken);
}

// Existing committed-only entrypoint retains its stricter behavior.
export function reconcilePendingCommittedAuthority(input: ReconciliationInput) {
  return reconcilePending(input, false);
}
// Trusted, independently fenced original-database maintenance only.
export function reconcilePendingAuthority(input: ReconciliationInput) {
  return reconcilePending(input, true);
}

/** Used only by the trusted coordinator while the exact drain mutex is held. */
export function reconcilePendingAuthorityWithinDrain(
  input: ReconciliationInput,
  token: symbol,
) {
  return reconcilePending(input, true, token);
}

// Compare the entire post-checkpoint permit inventory, not merely receipts
// for known operations. Extra or missing permits (even unused ones) are a
// contradiction, as are committed receipts for an anchored abort.
export function assertOriginalReceiptInventory(
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
  rows: readonly Record<string, unknown>[],
): void {
  planDenialReplay(snapshot, latest);
  const expected = new Map<string, Record<string, unknown>>();
  for (const { action } of latest.records.slice(snapshot.sequence)) {
    if (action.kind === "reserve" || action.kind === "intent") continue;
    if (
      action.kind !== "receipt-committed" &&
      action.kind !== "receipt-aborted"
    )
      throw sharedMaintenanceRefusal();
    const p = action.proof;
    const intent = latest.records[p.sequence - 1]?.action;
    if (
      intent?.kind !== "intent" ||
      intent.op !== action.op ||
      intent.denial.kind !== "exact-actions" ||
      expected.has(action.op)
    )
      throw sharedMaintenanceRefusal();
    const committed = action.kind === "receipt-committed";
    const actions = intent.denial.actions;
    expected.set(action.op, {
      op: action.op,
      deployment: p.deployment,
      sequence: String(p.sequence),
      hash: p.hash,
      epoch: String(p.epoch),
      actions,
      state: committed ? "consumed" : "aborted",
      writerXid: p.writerXid,
      receiptCount: committed ? actions.length : 0,
      proof: committed ? p : null,
    });
  }
  if (rows.length !== expected.size) throw sharedMaintenanceRefusal();
  for (const row of rows) {
    if (
      typeof row.op !== "string" ||
      !isDeepStrictEqual(row, expected.get(row.op))
    )
      throw sharedMaintenanceRefusal();
    expected.delete(row.op);
  }
  if (expected.size) throw sharedMaintenanceRefusal();
}

type CanonicalExpectation = {
  action: ExactAuthorityAction;
  generation: number | null;
  removal: number | null;
};

// A regrant following removal must have a strictly higher allocator stamp.
// Role changes without an intervening removal retain the exact result.
export function originalCanonicalExpectations(
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
): CanonicalExpectation[] {
  planDenialReplay(snapshot, latest);
  const expected = new Map<string, CanonicalExpectation>();
  for (const { action } of latest.records.slice(snapshot.sequence)) {
    if (action.kind === "committed" || action.kind === "aborted")
      throw sharedMaintenanceRefusal();
    if (action.kind !== "receipt-committed") continue;
    for (const receipt of action.proof.receipts) {
      const a = receipt.action;
      const key =
        "project" in a ? `member:${a.project}:${a.user}` : `user:${a.user}`;
      const previous = expected.get(key);
      if (previous) {
        if (
          previous.generation === null ||
          (previous.action.kind === "member-remove"
            ? a.generation <= previous.generation
            : a.generation !== previous.generation) ||
          (previous.action.kind === "member-role" &&
            (!("priorRole" in a) ||
              a.priorRole !== previous.action.nextRole)) ||
          (previous.action.kind === "user-disable" &&
            (!("priorDisabled" in a) || !a.priorDisabled))
        )
          throw sharedMaintenanceRefusal();
      }
      expected.set(key, {
        action: a,
        generation: receipt.generation,
        removal:
          a.kind === "member-remove"
            ? receipt.generation
            : (previous?.removal ?? null),
      });
    }
  }
  return [...expected.values()];
}

async function verifyCanonicalOriginal(
  db: MaintenanceConnection,
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
): Promise<void> {
  const expected = originalCanonicalExpectations(snapshot, latest);
  // A failed reservation can leave the DB ceiling below the anchor, never above.
  const { rows: clocks } = await db.query<{
    generation: number;
    ceiling: number;
  }>(
    "SELECT generation,ceiling FROM public.authoring_membership_clock WHERE singleton",
  );
  const clock = clocks[0];
  if (
    clocks.length !== 1 ||
    !clock ||
    !Number.isSafeInteger(clock.generation) ||
    !Number.isSafeInteger(clock.ceiling) ||
    clock.generation < 0 ||
    clock.generation > clock.ceiling ||
    clock.ceiling > latest.ceiling ||
    expected.some(
      ({ action, generation }) =>
        "project" in action &&
        (generation === null || generation > clock.generation),
    )
  )
    throw sharedMaintenanceRefusal();
  await db.query(`SET LOCAL ROLE "${catalogOwner}"`);
  const { rows: roles } = await db.query<{ login: string; role: string }>(
    "SELECT session_user::text AS login,current_user::text AS role",
  );
  if (
    roles.length !== 1 ||
    roles[0]?.login !== maintenanceLogin ||
    roles[0].role !== catalogOwner
  )
    throw sharedMaintenanceRefusal();

  // Projects are closed, never erased: a missing one is a contradiction. A
  // closed project has nobody left in it (#286).
  // Only an anchored user deletion can explain a cascaded pair tombstone.
  const deletedUsers = expected
    .filter((e) => e.action.kind === "user-delete")
    .map((e) => e.action.user);
  const { rows } = await db.query<{ consistent: boolean }>(
    `WITH expected AS (
       SELECT e->'action' AS a,(e->>'generation')::bigint AS generation,
         (e->>'removal')::integer AS removal
       FROM pg_catalog.jsonb_array_elements($1::jsonb) AS x(e)
     ), admission AS (
       SELECT generation FROM public.pilot_admission_clock WHERE singleton
     )
     SELECT (SELECT count(*) FROM admission)=1
       AND NOT EXISTS (SELECT 1 FROM public.users u
         WHERE u.admission_generation>(SELECT generation FROM admission))
       AND NOT EXISTS (SELECT 1 FROM public.project_members m
         LEFT JOIN public.revoked_project_member_versions t
           ON t.project_id=m.project_id AND t.user_id=m.user_id
         WHERE m.version>$3::integer OR t.last_version>=m.version)
       AND NOT EXISTS (SELECT 1 FROM public.projects c WHERE c.state='closed'
         AND EXISTS (SELECT 1 FROM public.project_members m WHERE m.project_id=c.id))
       AND NOT EXISTS (SELECT 1 FROM public.revoked_project_member_versions
         WHERE last_version>$3::integer)
       AND NOT EXISTS (
         SELECT 1 FROM expected e
         LEFT JOIN public.users u ON u.id=(e.a->>'user')::uuid
         LEFT JOIN public.projects p ON p.id=(e.a->>'project')::uuid
         LEFT JOIN public.project_members m ON m.project_id=p.id AND m.user_id=u.id
         LEFT JOIN public.revoked_project_member_versions t
           ON t.project_id=p.id AND t.user_id=u.id
         WHERE (CASE
           WHEN e.a->>'kind'='user-delete' THEN u.id IS NULL
           WHEN e.a->>'kind'='user-disable' THEN u.id IS NOT NULL
             AND u.admission_disabled AND u.admission_generation=e.generation
             AND e.generation<=(SELECT generation FROM admission)
           WHEN p.id IS NULL THEN false
           WHEN u.id IS NULL THEN e.a->>'kind'='member-remove'
             AND (e.a->>'user')::uuid=ANY($2::uuid[])
             AND m.user_id IS NULL AND t.user_id IS NULL
           WHEN e.a->>'kind'='member-remove' THEN t.last_version=e.generation
             AND (m.user_id IS NULL OR m.version>e.generation)
           WHEN e.a->>'kind'='member-role' THEN m.version=e.generation
             AND m.role=e.a->>'nextRole'
             AND (e.removal IS NULL OR t.last_version=e.removal)
           ELSE false END) IS DISTINCT FROM true
       ) AS consistent`,
    [JSON.stringify(expected), deletedUsers, clock.generation],
  );
  if (rows.length !== 1 || rows[0]?.consistent !== true)
    throw sharedMaintenanceRefusal();
}

async function verifyReceiptsAndRows(
  db: MaintenanceConnection,
  snapshot: JournalCheckpoint,
  latest: VerifiedJournal,
) {
  const { rows } = await db.query<Record<string, unknown>>(
    `SELECT p.op::text,p.deployment::text,p.anchored_sequence::text AS sequence,
       p.anchored_hash AS hash,p.epoch::text,p.actions,p.state,p.writer_xid::text AS "writerXid",
       (SELECT count(*)::integer FROM public.authority_journal_receipts r WHERE r.op=p.op) AS "receiptCount",
       public.read_committed_authority_receipts(p.op,p.deployment,p.anchored_sequence,p.anchored_hash,p.epoch,p.actions) AS proof
     FROM public.authority_journal_permits p
     WHERE p.anchored_sequence>$1::bigint OR p.deployment<>$2::uuid OR p.state='pending'`,
    [snapshot.sequence, latest.deployment],
  );
  assertOriginalReceiptInventory(snapshot, latest, rows);
  await verifyCanonicalOriginal(db, snapshot, latest);
}

/** Original physical DB only, under the same terminal drain mutex as the
 * coordinator. This is the receipt-inventory portion of the pre-restore
 * cross-check, including affected canonical rows and global clock bounds.
 * This is not a complete authenticated snapshot comparison or restore permission. */
export async function verifyOriginalReceiptInventoryWithinDrain(
  input: ReconciliationInput,
  token: symbol,
  snapshot: JournalCheckpoint,
  historical?: { signed: AuthenticatedBaseline; manifestDigest: string },
): Promise<VerifiedJournal> {
  const { gate, closed, journal, original, operatorLogin, connectMaintenance } =
    input;
  await gate.assertHeldDrain(closed, token);
  await verifySharedDatabaseClosed(original, closed, operatorLogin);
  const latest = await journal.verify();
  if (latest.deployment !== closed.deployment) throw sharedMaintenanceRefusal();
  planDenialReplay(snapshot, latest);
  const db = await connectMaintenance();
  let committed = false;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await attestMaintenance(db, closed, {
      deployment: closed.deployment,
      epoch: closed.epoch - 1,
    });
    await verifyReceiptsAndRows(db, snapshot, latest);
    if (historical) {
      const baseline = await journal.verifyBaseline(
        historical.signed,
        historical.manifestDigest,
        latest,
      );
      if (
        !isDeepStrictEqual(baseline.checkpoint, snapshot) ||
        !isDeepStrictEqual(baseline.fence.database, closed.database) ||
        baseline.fence.epoch > closed.epoch
      )
        throw sharedMaintenanceRefusal();
      assertCanonicalBaseline(
        baseline.authority,
        snapshot,
        latest,
        await readCanonicalAuthority(db),
      );
    }
    await db.query("COMMIT");
    committed = true;
  } finally {
    db.release(!committed);
  }
  await verifySharedDatabaseClosed(original, closed, operatorLogin);
  await gate.assertHeldDrain(closed, token);
  const current = await journal.verify();
  if (current.head !== latest.head || current.sequence !== latest.sequence)
    throw sharedMaintenanceRefusal();
  return current;
}

/** Capture a complete canonical projection on the attested original DB, under
 * the same held drain as the backup manifest. No candidate writes or OPEN. */
export async function captureCanonicalBaselineWithinDrain(
  input: ReconciliationInput,
  token: symbol,
  manifestDigest: string,
): Promise<AuthenticatedBaseline> {
  const { gate, closed, journal, original, operatorLogin, connectMaintenance } =
    input;
  await gate.assertHeldDrain(closed, token);
  await verifySharedDatabaseClosed(original, closed, operatorLogin);
  const latest = await journal.verify();
  if (latest.pending.size || latest.deployment !== closed.deployment)
    throw sharedMaintenanceRefusal();
  const checkpoint = {
    deployment: latest.deployment,
    sequence: latest.sequence,
    head: latest.head,
    ceiling: latest.ceiling,
  };
  const db = await connectMaintenance();
  let committed = false;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await attestMaintenance(db, closed, {
      deployment: closed.deployment,
      epoch: closed.epoch - 1,
    });
    await verifyCanonicalOriginal(db, checkpoint, latest);
    const authority = await readCanonicalAuthority(db);
    await db.query("COMMIT");
    committed = true;
    await verifySharedDatabaseClosed(original, closed, operatorLogin);
    await gate.assertHeldDrain(closed, token);
    return await journal.sealBaseline({
      format: 1,
      fence: closed,
      checkpoint,
      manifestDigest,
      authority,
    });
  } finally {
    db.release(!committed);
  }
}

/** #1239: the same projection while both services run, read from exactly the
 * exported snapshot that is being dumped. `latest` is the journal as it was
 * before that snapshot was taken; the caller proves that it is still the same
 * afterwards. Every removal is written there first, so then the snapshot holds
 * all of them and no other. */
export async function readAuthorityAtSnapshot(
  input: {
    /** Its epoch is the open one: nothing was closed for this copy. */
    fence: AdmissionFence;
    latest: VerifiedJournal;
    connectMaintenance: ReconciliationInput["connectMaintenance"];
  },
  snapshotId: string,
): Promise<CanonicalAuthority> {
  const { fence, latest, connectMaintenance } = input;
  if (
    !/^[0-9A-F]+(?:-[0-9A-F]+)*$/u.test(snapshotId) ||
    latest.pending.size ||
    latest.deployment !== fence.deployment
  )
    throw sharedMaintenanceRefusal();
  const { deployment, sequence, head, ceiling } = latest;
  const db = await connectMaintenance();
  let committed = false;
  try {
    await db.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    await db.query(`SET TRANSACTION SNAPSHOT '${snapshotId}'`);
    await attestMaintenance(db, fence, { deployment, epoch: fence.epoch });
    await verifyReceiptsAndRows(
      db,
      { deployment, sequence, head, ceiling },
      latest,
    );
    const authority = await readCanonicalAuthority(db);
    await db.query("COMMIT");
    committed = true;
    return authority;
  } finally {
    db.release(!committed);
  }
}

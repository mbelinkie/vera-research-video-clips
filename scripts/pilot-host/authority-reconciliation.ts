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

/** The maintenance owner must invoke this on the original database BEFORE
 * any restore or replacement, on an authenticated operator connection. The
 * durable closed fence and the database control proof must match that exact
 * cluster and database. A receipt read after restore cannot prove abort. */
export async function reconcilePendingCommittedAuthority(input: {
  gate: SharedAdmissionGate;
  closed: AdmissionFence;
  journal: AuthorityJournal;
  original: DatabaseFenceConnection;
  operatorLogin: string;
}): Promise<{ reconciled: string | null }> {
  const { gate, closed, journal, original, operatorLogin } = input;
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
    const { rows: enforcement } = await original.query<{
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
    const { rows } = await original.query<{ proof: unknown }>(
      `SELECT public.read_committed_authority_receipts($1,$2,$3,$4,$5,$6) AS proof`,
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
    const proof = rows[0]?.proof;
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

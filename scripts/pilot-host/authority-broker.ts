// TL#1256: trusted host-side broker protocol. This module must run outside
// the runtime process with its own login and private journal roots. No public
// HTTP endpoint, runtime-held broker credential or shared activation is added.
import { randomUUID } from "node:crypto";
import {
  AuthorityJournal,
  type JournalCheckpoint,
  type VerifiedJournal,
} from "./authority-journal.ts";
import {
  assertExactReceipt,
  validExactIntent,
  type ExactAuthorityAction,
  type ReceiptKey,
} from "./authority-receipts.ts";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
  type AdmissionLease,
} from "./shared-admission-fence.ts";

const refuse = () =>
  new Error(
    "Shared authority operation refused; reconciliation may be required",
  );
const brokerRole = "vera_authority_journal_broker";

export interface AuthorityPermitDatabase {
  register(key: ReceiptKey): Promise<void>;
  readCommitted(key: ReceiptKey): Promise<unknown>;
  revoke(key: ReceiptKey): Promise<boolean>;
}

type BrokerConnection = {
  query<Row extends Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }>;
  release(): void;
};

/** The host must bind the separate broker pool to the independently verified
 * exact cluster/DB, not derive a broker URL from runtime credentials. This
 * adapter additionally checks the physical session's login and DB OID/name.
 * The connection provider must impose bounded connect/statement timeouts and
 * report terminal query completion before rejecting. The trusted host wiring
 * and exact cluster attestation remain prerequisites to shared activation. */
export function authorityPermitDatabase(
  identity: AdmissionIdentity,
  connectVerified: () => Promise<BrokerConnection>,
): AuthorityPermitDatabase {
  const query = async <Row extends Record<string, unknown>>(
    sql: string,
    values: unknown[],
  ) => {
    const db = await connectVerified();
    try {
      const { rows } = await db.query<{
        login: string;
        role: string;
        name: string;
        oid: string;
        isolation: string;
      }>(`SELECT session_user::text AS login,current_user::text AS role,
        pg_catalog.current_database() AS name,d.oid::text AS oid,
        pg_catalog.current_setting('transaction_isolation') AS isolation
        FROM pg_catalog.pg_database d WHERE d.datname=pg_catalog.current_database()`);
      const r = rows[0];
      if (
        rows.length !== 1 ||
        !r ||
        r.login !== brokerRole ||
        r.role !== brokerRole ||
        r.name !== identity.database.databaseName ||
        r.oid !== identity.database.databaseOid ||
        r.isolation !== "read committed"
      )
        throw refuse();
      return await db.query<Row>(sql, values);
    } finally {
      db.release();
    }
  };
  const checkKey = (key: ReceiptKey) => {
    if (
      key.deployment !== identity.deployment ||
      key.epoch !== identity.epoch ||
      !validExactIntent({
        kind: "exact-actions",
        epoch: key.epoch,
        actions: key.actions,
      })
    )
      throw refuse();
  };
  return {
    async register(key) {
      checkKey(key);
      await query(
        `SELECT public.register_authority_permit($1,$2,$3,$4,$5,
          pg_catalog.clock_timestamp()+interval '60 seconds')`,
        [
          key.op,
          key.sequence,
          key.hash,
          JSON.stringify(key.actions),
          key.epoch,
        ],
      );
    },
    async readCommitted(key) {
      checkKey(key);
      const { rows } = await query<{ proof: unknown }>(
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
      if (rows.length !== 1) throw refuse();
      return rows[0]!.proof;
    },
    async revoke(key) {
      checkKey(key);
      const { rows } = await query<{ revoked: boolean }>(
        "SELECT public.revoke_authority_permit($1,$2) AS revoked",
        [key.op, key.epoch],
      );
      if (rows.length !== 1 || typeof rows[0]?.revoked !== "boolean")
        throw refuse();
      return rows[0].revoked;
    },
  };
}

function exactJournal(state: VerifiedJournal, identity: AdmissionIdentity) {
  if (
    state.deployment !== identity.deployment ||
    state.records.some(
      ({ action }) =>
        action.kind !== "reserve" &&
        action.kind !== "receipt-committed" &&
        !(action.kind === "intent" && action.denial.kind === "exact-actions"),
    )
  )
    throw refuse();
}

type Active = {
  lease: AdmissionLease;
  key?: ReceiptKey;
  checkpoint?: JournalCheckpoint;
};

/** One admitted, serialized broker operation at a time. A runtime caller
 * acquires canonical catalog locks before begin; after receiving the selector
 * it performs guarded DML and commits, then requests completion. Neither
 * success nor abort assertions from that caller are accepted as evidence.
 * The broker never waits on catalog rows. Incomplete outcomes close the host
 * fence and retain the anchored intent, even when revoke returns true. */
export class AuthorityBroker {
  private active: Active | undefined;
  private busy = false;
  private failed = false;
  constructor(
    private readonly identity: AdmissionIdentity,
    private readonly gate: SharedAdmissionGate,
    private readonly journal: AuthorityJournal,
    private readonly database: AuthorityPermitDatabase,
  ) {}

  async begin(actions: ExactAuthorityAction[]): Promise<string> {
    if (this.failed || this.active || this.busy) throw refuse();
    const denial = structuredClone({
      kind: "exact-actions",
      epoch: this.identity.epoch,
      actions,
    });
    if (!validExactIntent(denial)) throw refuse();
    this.busy = true;
    try {
      const lease = await this.gate.admit(this.identity, "broker", "broker");
      this.active = { lease };
      const prior = await this.journal.verify();
      exactJournal(prior, this.identity);
      if (prior.pending.size) throw refuse();
      const op = randomUUID();
      const checkpoint = await this.journal.append({
        kind: "intent",
        op,
        denial,
      });
      const key: ReceiptKey = {
        op,
        deployment: checkpoint.deployment,
        sequence: checkpoint.sequence,
        hash: checkpoint.head,
        epoch: this.identity.epoch,
        actions: denial.actions,
      };
      this.active.key = key;
      this.active.checkpoint = checkpoint;
      await this.database.register(key);
      return op;
    } catch (error) {
      if (this.active) await this.closeUncertain(this.active);
      throw error;
    } finally {
      this.busy = false;
    }
  }

  async complete(op: string): Promise<void> {
    const active = this.active;
    if (
      this.failed ||
      this.busy ||
      !active?.key ||
      !active.checkpoint ||
      active.key.op !== op
    )
      throw refuse();
    this.busy = true;
    try {
      const before = await this.journal.verify();
      exactJournal(before, this.identity);
      if (
        before.head !== active.checkpoint.head ||
        before.sequence !== active.checkpoint.sequence ||
        before.pending.size !== 1 ||
        !before.pending.has(op)
      )
        throw refuse();
      const proof = await this.database.readCommitted(active.key);
      assertExactReceipt(proof, active.key, before.ceiling);
      const checkpoint = await this.journal.append({
        kind: "receipt-committed",
        op,
        proof,
      });
      const after = await this.journal.verify();
      exactJournal(after, this.identity);
      if (
        after.head !== checkpoint.head ||
        after.sequence !== checkpoint.sequence ||
        after.pending.size !== 0
      )
        throw refuse();
      await active.lease.release();
      this.active = undefined;
    } catch (error) {
      await this.closeUncertain(active);
      throw error;
    } finally {
      this.busy = false;
    }
  }

  async writerFailed(op: string): Promise<never> {
    const active = this.active;
    if (this.failed || this.busy || !active?.key || active.key.op !== op)
      throw refuse();
    this.busy = true;
    try {
      await this.closeUncertain(active);
      throw refuse();
    } finally {
      this.busy = false;
    }
  }

  private async closeUncertain(active: Active) {
    this.failed = true;
    // If close itself fails, retain the lease as a durable incomplete drain
    // marker. Never reopen or pretend a failed close is a successful one.
    await this.gate.close(this.identity, randomUUID());
    if (active.key) {
      // A false/busy/rejected revoke proves nothing. The pending journal
      // record remains until the fenced original DB is reconciled.
      try {
        await this.database.revoke(active.key);
      } catch {
        // Already CLOSED; do not erase the uncertainty.
      }
    }
    await active.lease.release();
    this.active = undefined;
  }
}

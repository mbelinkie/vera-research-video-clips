// TL#1256: trusted host-side broker protocol. This module must run outside
// the runtime process with its own login and private journal roots. No public
// HTTP endpoint, runtime-held broker credential or shared activation is added.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { Pool } from "pg";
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
export const authorityBrokerRole = "vera_authority_journal_broker";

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
  release(destroy?: boolean): void;
};

/** Each operation gets a separately authenticated physical session and reads
 * its exact cluster identifier on that connection before any permit SQL.
 * PostgreSQL 16 exposes pg_control_system through its built-in ACL; if that
 * function is unavailable or denied, refuse rather than add privileges.
 * No application endpoint or runtime-held connection is suitable. The provider
 * must supply a fresh session, bounded connection/transport timeouts, and
 * destroy a session on uncertain transport failure; a timeout is never proof
 * that the statement aborted. */
export function authorityPermitDatabase(
  identity: AdmissionIdentity,
  connect: () => Promise<BrokerConnection>,
): AuthorityPermitDatabase & { verify(): Promise<void> } {
  const query = async <Row extends Record<string, unknown>>(
    sql: string,
    values: unknown[],
  ) => {
    const db = await connect();
    let committed = false;
    try {
      await db.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await db.query("SET LOCAL statement_timeout = '5s'");
      await db.query("SET LOCAL lock_timeout = '2s'");
      await db.query("SET LOCAL idle_in_transaction_session_timeout = '10s'");
      const { rows } = await db.query<{
        login: string;
        role: string;
        name: string;
        oid: string;
        isolation: string;
        systemIdentifier: string;
      }>(
        `SELECT session_user::text AS login,current_user::text AS role,
        pg_catalog.current_database() AS name,d.oid::text AS oid,
        pg_catalog.current_setting('transaction_isolation') AS isolation,
        c.system_identifier::text AS "systemIdentifier"
        FROM pg_catalog.pg_database d CROSS JOIN pg_catalog.pg_control_system() c
        WHERE d.datname=pg_catalog.current_database()`,
      );
      const r = rows[0];
      if (
        rows.length !== 1 ||
        !r ||
        r.login !== authorityBrokerRole ||
        r.role !== authorityBrokerRole ||
        r.name !== identity.database.databaseName ||
        r.oid !== identity.database.databaseOid ||
        r.isolation !== "read committed" ||
        r.systemIdentifier !== identity.database.systemIdentifier
      )
        throw refuse();
      // The protected register/revoke functions compare this transaction-local
      // binding with the actual deployment. It is not an authorization
      // credential; their separately provisioned EXECUTE ACL remains required.
      await db.query(
        "SELECT pg_catalog.set_config('vera.authority_deployment',$1,true)",
        [identity.deployment],
      );
      const result = await db.query<Row>(sql, values);
      await db.query("COMMIT");
      committed = true;
      return result;
    } finally {
      // No pool reuse on uncertainty, even for a failed attestation.
      db.release(!committed);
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
    async verify() {
      await query("SELECT 1", []);
    },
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

/** Host-only provider. A transport timeout destroys the physical session;
 * it never establishes abort. Broker failure retains the pending intent
 * and denies new admissions until original-cluster reconciliation. */
export function openAuthorityPermitDatabase(
  identity: AdmissionIdentity,
  brokerConnectionString: string,
): {
  database: AuthorityPermitDatabase;
  /** Log in and prove the exact database, without touching any permit. */
  verify(): Promise<void>;
  close(): Promise<void>;
} {
  const url = new URL(brokerConnectionString);
  if (
    !["postgres:", "postgresql:"].includes(url.protocol) ||
    decodeURIComponent(url.username) !== authorityBrokerRole
  )
    throw refuse();
  const pool = new Pool({
    connectionString: brokerConnectionString,
    max: 1,
    connectionTimeoutMillis: 2_000,
    query_timeout: 8_000,
    statement_timeout: 5_000,
    idle_in_transaction_session_timeout: 10_000,
  });
  const database = authorityPermitDatabase(identity, () => pool.connect());
  return {
    database,
    verify: () => database.verify(),
    close: () => pool.end(),
  };
}

function exactJournal(state: VerifiedJournal, identity: AdmissionIdentity) {
  if (
    state.deployment !== identity.deployment ||
    state.records.some(
      ({ action }) =>
        action.kind !== "reserve" &&
        action.kind !== "receipt-committed" &&
        action.kind !== "receipt-aborted" &&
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
    // Two people can change members at the same moment. The first already
    // holds every catalog lock it needs, so waiting here cannot deadlock.
    for (
      const until = Date.now() + 5_000;
      !this.failed && (this.active || this.busy) && Date.now() < until;
    )
      await delay(10);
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

  /** Called only after the listener has stopped and all handlers settled. */
  assertDrained(): void {
    if (this.failed || this.busy || this.active) throw refuse();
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

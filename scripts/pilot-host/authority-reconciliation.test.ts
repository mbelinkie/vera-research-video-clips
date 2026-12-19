import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
} from "./authority-journal.ts";
import { reconcilePendingCommittedAuthority } from "./authority-reconciliation.ts";
import {
  SharedAdmissionGate,
  type AdmissionIdentity,
} from "./shared-admission-fence.ts";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import { fencedRoles } from "./shared-maintenance.ts";
import type {
  AuthorityReceiptProof,
  ExactAuthorityAction,
} from "./authority-receipts.ts";

const independentDevice = () => {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
};

it.skipIf(!independentDevice())(
  "only anchors an exact committed receipt on the drained original cluster and never reopens admissions",
  async () => {
    const root = await mkdtemp(
      join(await realpath(tmpdir()), "reconcile-fence-"),
    );
    const primary = await mkdtemp(
      join(await realpath(tmpdir()), "reconcile-journal-"),
    );
    const independent = await mkdtemp("/dev/shm/reconcile-anchor-");
    try {
      const identity: AdmissionIdentity = {
        deployment: randomUUID(),
        epoch: 1,
        database: {
          systemIdentifier: "123456789",
          databaseOid: "17000",
          databaseName: "synthetic",
        },
      };
      const gate = new SharedAdmissionGate(root);
      const initial = await gate.initializeClosed(identity, randomUUID());
      await gate.openVerified(initial, () => Promise.resolve("a".repeat(64)));
      const lease = await gate.admit(identity, "authoring", "http");
      const paths = { deployment: identity.deployment, primary, independent };
      await initializeAuthorityJournal(paths, randomBytes(32), 100);
      const journal = new AuthorityJournal(paths);
      const op = randomUUID();
      const action: ExactAuthorityAction = {
        kind: "member-remove",
        project: randomUUID(),
        user: randomUUID(),
        generation: 3,
        priorRole: "editor",
      };
      const checkpoint = await journal.append({
        kind: "intent",
        op,
        denial: { kind: "exact-actions", epoch: 1, actions: [action] },
      });
      const exact: AuthorityReceiptProof = {
        op,
        deployment: identity.deployment,
        epoch: 1,
        hash: checkpoint.head,
        sequence: checkpoint.sequence,
        writerXid: "1001",
        receipts: [{ index: 0, action, generation: 4 }],
      };
      const closed = await gate.close(identity, randomUUID());
      let proof: unknown = exact;
      let cluster = identity.database.systemIdentifier;
      let backend = false;
      let enabled = true;
      let receiptReads = 0;
      const original: DatabaseFenceConnection = {
        release() {},
        query<Row extends Record<string, unknown>>(
          sql: string,
          values?: unknown[],
        ) {
          let rows: unknown[];
          if (sql.includes("pg_control_system"))
            rows = [
              {
                ...identity.database,
                systemIdentifier: cluster,
                sessionUser: "operator",
                currentUser: "operator",
                operator: true,
              },
            ];
          else if (sql.includes("has_database_privilege"))
            rows = fencedRoles.map((name) => ({
              name,
              safe: true,
              isolated: true,
              canLogin: false,
              canConnect: false,
            }));
          else if (sql.includes("pg_stat_activity"))
            rows = backend ? [{ pid: 12 }] : [];
          else if (sql.includes("pg_prepared_xacts")) rows = [{ count: 0 }];
          else if (sql.includes("authority_enforcement_state"))
            rows = [{ enabled, deployment: identity.deployment, epoch: "1" }];
          else if (sql.includes("read_committed_authority_receipts")) {
            receiptReads++;
            expect(values).toEqual([
              op,
              identity.deployment,
              checkpoint.sequence,
              checkpoint.head,
              1,
              JSON.stringify([action]),
            ]);
            rows = [{ proof }];
          } else throw new Error("Unexpected query: " + sql);
          return Promise.resolve({ rows: rows as Row[] });
        },
      };
      const run = () =>
        reconcilePendingCommittedAuthority({
          gate,
          closed,
          journal,
          original,
          operatorLogin: "operator",
        });
      await expect(run()).rejects.toThrow();
      expect(receiptReads).toBe(0);
      await lease.release();
      cluster = "987654321";
      await expect(run()).rejects.toThrow();
      cluster = identity.database.systemIdentifier;
      backend = true;
      await expect(run()).rejects.toThrow();
      backend = false;
      enabled = false;
      await expect(run()).rejects.toThrow();
      enabled = true;
      expect(receiptReads).toBe(0);
      for (const wrong of [
        null,
        { ...exact, hash: "b".repeat(64) },
        { ...exact, receipts: [] },
        { ...exact, receipts: [{ index: 0, action, generation: 101 }] },
      ]) {
        proof = wrong;
        await expect(run()).rejects.toThrow();
        expect((await journal.verify()).head).toBe(checkpoint.head);
        expect((await journal.verify()).pending.has(op)).toBe(true);
      }
      proof = exact;
      await expect(run()).resolves.toEqual({ reconciled: op });
      expect((await journal.verify()).pending.size).toBe(0);
      expect((await journal.verify()).records.at(-1)?.action).toEqual({
        kind: "receipt-committed",
        op,
        proof: exact,
      });
      await expect(run()).resolves.toEqual({ reconciled: null });
      await expect(
        gate.admit({ ...identity, epoch: closed.epoch }, "authoring", "http"),
      ).rejects.toThrow();
    } finally {
      for (const path of [root, primary, independent])
        await rm(path, { recursive: true, force: true });
    }
  },
);

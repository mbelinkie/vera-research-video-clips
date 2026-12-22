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
import {
  originalCanonicalExpectations,
  reconcilePendingCommittedAuthority,
  reconcilePendingAuthorityWithinDrain,
  verifyOriginalReceiptInventoryWithinDrain,
} from "./authority-reconciliation.ts";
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
      const baseline = await journal.verify();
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
      const exactRow = {
        op,
        deployment: identity.deployment,
        epoch: "1",
        hash: checkpoint.head,
        sequence: String(checkpoint.sequence),
        writerXid: exact.writerXid,
        actions: [action],
        state: "consumed",
        receiptCount: 1,
        proof: exact,
      };
      let inventory: unknown[] = [exactRow];
      const closed = await gate.close(identity, randomUUID());
      let proof: unknown = exact;
      let cluster = identity.database.systemIdentifier;
      let backend = false;
      let enabled = true;
      let receiptReads = 0;
      let maintenanceCluster = identity.database.systemIdentifier;
      let maintenanceRole = "vera_authority_maintenance";
      let maintenanceLogin = "vera_authority_maintenance";
      let ownerSwitch = "";
      let clock = { generation: 4, ceiling: 100 };
      let canonical = true;
      let destroyed = false;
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
          else throw new Error("Unexpected operator query: " + sql);
          return Promise.resolve({ rows: rows as Row[] });
        },
      };
      const connectMaintenance = () => {
        ownerSwitch = "";
        destroyed = false;
        return Promise.resolve({
          release(destroy?: boolean) {
            destroyed = destroy === true;
          },
          query<Row extends Record<string, unknown>>(
            sql: string,
            values?: unknown[],
          ) {
            let rows: unknown[] = [];
            if (sql.includes("pg_control_system"))
              rows = [
                {
                  login: maintenanceLogin,
                  role: maintenanceRole,
                  name: identity.database.databaseName,
                  oid: identity.database.databaseOid,
                  systemIdentifier: maintenanceCluster,
                  safe: true,
                },
              ];
            else if (sql.startsWith("SET LOCAL ROLE"))
              ownerSwitch = sql.split('"')[1]!;
            else if (sql.includes("session_user::text"))
              rows = [
                {
                  login: maintenanceLogin,
                  role: ownerSwitch || maintenanceRole,
                },
              ];
            else if (sql.includes("authority_enforcement_state")) {
              expect(ownerSwitch).toBe("vera_authority_state_owner");
              rows = [{ enabled, deployment: identity.deployment, epoch: "1" }];
            } else if (
              sql.includes("FROM public.authority_journal_permits p")
            ) {
              expect(ownerSwitch).toBe("vera_authority_state_owner");
              expect(values).toEqual([baseline.sequence, identity.deployment]);
              expect(sql).toContain("p.state='pending'");
              rows = inventory;
            } else if (sql.includes("FROM public.authoring_membership_clock")) {
              expect(ownerSwitch).toBe("vera_authority_state_owner");
              rows = [clock];
            } else if (sql.includes("WITH expected AS")) {
              expect(ownerSwitch).toBe("vera_catalog_owner");
              expect(values).toEqual([
                JSON.stringify([{ action, generation: 4, removal: 4 }]),
                [],
                clock.generation,
              ]);
              rows = [{ consistent: canonical }];
            } else if (sql.includes("read_committed_authority_receipts")) {
              expect(ownerSwitch).toBe("vera_authority_state_owner");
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
            } else if (!/^(BEGIN |SET LOCAL |COMMIT$)/u.test(sql))
              throw new Error("Unexpected maintenance query: " + sql);
            return Promise.resolve({ rows: rows as Row[] });
          },
        });
      };
      const run = () =>
        reconcilePendingCommittedAuthority({
          gate,
          closed,
          journal,
          original,
          operatorLogin: "operator",
          connectMaintenance,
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
      maintenanceCluster = "987654321";
      await expect(run()).rejects.toThrow();
      expect(destroyed).toBe(true);
      maintenanceCluster = identity.database.systemIdentifier;
      maintenanceLogin = "operator";
      maintenanceRole = "operator";
      await expect(run()).rejects.toThrow();
      expect(destroyed).toBe(true);
      maintenanceLogin = maintenanceRole = "vera_authority_maintenance";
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
      const input = {
        gate,
        closed,
        journal,
        original,
        operatorLogin: "operator",
        connectMaintenance,
      };
      await expect(
        reconcilePendingAuthorityWithinDrain(input, Symbol("forged")),
      ).rejects.toThrow();
      expect((await journal.verify()).pending.has(op)).toBe(true);
      const expired = await gate.withDrainedFence(closed, async (token) => {
        await expect(
          reconcilePendingAuthorityWithinDrain(
            { ...input, gate: new SharedAdmissionGate(root) },
            token,
          ),
        ).rejects.toThrow();
        await expect(
          reconcilePendingAuthorityWithinDrain(input, token),
        ).resolves.toEqual({ reconciled: op });
        return token;
      });
      await expect(
        reconcilePendingAuthorityWithinDrain(input, expired),
      ).rejects.toThrow();
      expect((await journal.verify()).pending.size).toBe(0);
      expect((await journal.verify()).records.at(-1)?.action).toEqual({
        kind: "receipt-committed",
        op,
        proof: exact,
      });
      await expect(run()).resolves.toEqual({ reconciled: null });
      await gate.withDrainedFence(closed, async (token) => {
        const verify = () =>
          verifyOriginalReceiptInventoryWithinDrain(input, token, baseline);
        await expect(verify()).resolves.toMatchObject({ pending: new Map() });
        for (const bad of [
          [],
          [exactRow, { ...exactRow, op: randomUUID() }],
          [{ ...exactRow, state: "aborted" }],
          [{ ...exactRow, proof: null }],
          [{ ...exactRow, receiptCount: 2 }],
          [
            {
              ...exactRow,
              proof: {
                ...exact,
                receipts: [{ ...exact.receipts[0], generation: 5 }],
              },
            },
          ],
        ]) {
          inventory = bad;
          await expect(verify()).rejects.toThrow();
          expect(destroyed).toBe(true);
        }
        inventory = [exactRow];
        for (const wrong of [
          { generation: 3, ceiling: 100 },
          { generation: 4, ceiling: 101 },
          { generation: 101, ceiling: 100 },
        ]) {
          clock = wrong;
          await expect(verify()).rejects.toThrow();
          expect(destroyed).toBe(true);
        }
        clock = { generation: 4, ceiling: 100 };
        canonical = false;
        await expect(verify()).rejects.toThrow();
        expect(destroyed).toBe(true);
        canonical = true;
        await expect(verify()).resolves.toMatchObject({ pending: new Map() });
        await expect(
          verifyOriginalReceiptInventoryWithinDrain(input, token, {
            ...baseline,
            head: "b".repeat(64),
          }),
        ).rejects.toThrow();
      });
      await expect(
        verifyOriginalReceiptInventoryWithinDrain(input, expired, baseline),
      ).rejects.toThrow();
      await expect(
        gate.admit({ ...identity, epoch: closed.epoch }, "authoring", "http"),
      ).rejects.toThrow();
      // A fresh grant can intervene after a removal. The next anchored
      // role change must refer to its new stamp, and a later denial must
      // agree exactly with the previously anchored role and version.
      const append = async (next: ExactAuthorityAction, generation: number) => {
        const nextOp = randomUUID();
        const intent = await journal.append({
          kind: "intent",
          op: nextOp,
          denial: { kind: "exact-actions", epoch: 1, actions: [next] },
        });
        await journal.append({
          kind: "receipt-committed",
          op: nextOp,
          proof: {
            op: nextOp,
            deployment: identity.deployment,
            epoch: 1,
            hash: intent.head,
            sequence: intent.sequence,
            writerXid: "1002",
            receipts: [{ index: 0, action: next, generation }],
          },
        });
      };
      const roleChange: ExactAuthorityAction = {
        ...action,
        kind: "member-role",
        generation: 5,
        nextRole: "viewer",
      };
      await append(roleChange, 6);
      expect(
        originalCanonicalExpectations(baseline, await journal.verify()),
      ).toEqual([{ action: roleChange, generation: 6, removal: 4 }]);
      await append({ ...action, generation: 6, priorRole: "editor" }, 7);
      const contradictory = await journal.verify();
      expect(() =>
        originalCanonicalExpectations(baseline, contradictory),
      ).toThrow();
    } finally {
      for (const path of [root, primary, independent])
        await rm(path, { recursive: true, force: true });
    }
  },
);

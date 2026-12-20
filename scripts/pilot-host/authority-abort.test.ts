import { randomBytes, randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import {
  AuthorityJournal,
  initializeAuthorityJournal,
  planDenialReplay,
} from "./authority-journal.ts";
import {
  reconcilePendingAuthority,
  assertOriginalReceiptInventory,
} from "./authority-reconciliation.ts";
import { SharedAdmissionGate } from "./shared-admission-fence.ts";
import type { DatabaseFenceConnection } from "./shared-database-fence.ts";
import type { ExactAuthorityAction } from "./authority-receipts.ts";
import { fencedRoles } from "./shared-maintenance.ts";

const independentDevice = () => {
  try {
    return statSync(tmpdir()).dev !== statSync("/dev/shm").dev;
  } catch {
    return false;
  }
};

it.skipIf(!independentDevice())(
  "only anchors a revoked exact unused permit with unchanged original canonical before-state",
  async () => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "abort-fence-"));
    const primary = await mkdtemp(
      join(await realpath(tmpdir()), "abort-journal-"),
    );
    const independent = await mkdtemp("/dev/shm/abort-anchor-");
    try {
      const identity = {
        deployment: randomUUID(),
        epoch: 1,
        database: {
          systemIdentifier: "12345",
          databaseOid: "17890",
          databaseName: "synthetic",
        },
      };
      const gate = new SharedAdmissionGate(root);
      const initial = await gate.initializeClosed(identity, randomUUID());
      await gate.openVerified(initial, () => Promise.resolve("a".repeat(64)));
      const closed = await gate.close(identity, randomUUID());
      const paths = { deployment: identity.deployment, primary, independent };
      await initializeAuthorityJournal(paths, randomBytes(32), 100);
      const journal = new AuthorityJournal(paths);
      const baseline = await journal.verify();
      const op = randomUUID();
      const user = randomUUID();
      const actions: ExactAuthorityAction[] = [
        {
          kind: "member-remove",
          project: randomUUID(),
          user,
          generation: 3,
          priorRole: "editor",
        },
        { kind: "user-disable", user, generation: 0, priorDisabled: false },
      ];
      const checkpoint = await journal.append({
        kind: "intent",
        op,
        denial: { kind: "exact-actions", epoch: 1, actions },
      });
      const values = [
        op,
        identity.deployment,
        checkpoint.sequence,
        checkpoint.head,
        1,
        JSON.stringify(actions),
      ];
      const original: DatabaseFenceConnection = {
        release() {},
        query<Row extends Record<string, unknown>>(sql: string) {
          let rows: unknown[] = [];
          if (sql.includes("pg_control_system"))
            rows = [
              {
                ...identity.database,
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
          else if (sql.includes("pg_prepared_xacts")) rows = [{ count: 0 }];
          else if (!sql.includes("pg_stat_activity"))
            throw new Error("unexpected operator SQL");
          return Promise.resolve({ rows: rows as Row[] });
        },
      };
      let permit: "missing" | "pending" | "consumed" | "aborted" = "pending";
      let writerXid: string | null = null;
      let receiptCount = 0;
      let revoked = true;
      let unchanged = true;
      let roleSwitch = true;
      let commits = 0;
      let revokeCalls = 0;
      let canonicalChecks = 0;
      let destroyed = false;
      let uncertainCommit = false;
      const connectMaintenance = () => {
        let role = "vera_authority_maintenance";
        let local = permit;
        let changed = false;
        return Promise.resolve({
          release(destroy?: boolean) {
            destroyed = destroy === true;
          },
          query<Row extends Record<string, unknown>>(
            sql: string,
            params?: unknown[],
          ) {
            let rows: unknown[] = [];
            if (sql.includes("pg_control_system"))
              rows = [
                {
                  login: "vera_authority_maintenance",
                  role,
                  name: identity.database.databaseName,
                  oid: identity.database.databaseOid,
                  systemIdentifier: identity.database.systemIdentifier,
                  safe: true,
                },
              ];
            else if (sql.startsWith("SET LOCAL ROLE")) {
              const next = sql.split('"')[1]!;
              if (next !== "vera_catalog_owner" || roleSwitch) role = next;
            } else if (sql.includes("session_user::text"))
              rows = [{ login: "vera_authority_maintenance", role }];
            else if (sql.includes("authority_enforcement_state"))
              rows = [
                { enabled: true, deployment: identity.deployment, epoch: "1" },
              ];
            else if (sql.includes("read_committed_authority_receipts")) {
              expect(role).toBe("vera_authority_state_owner");
              expect(params).toEqual(values);
              rows = [{ proof: null }];
            } else if (sql.includes("FOR UPDATE OF p NOWAIT")) {
              expect(role).toBe("vera_authority_state_owner");
              expect(params).toEqual(values);
              rows =
                local === "missing"
                  ? []
                  : [{ state: local, writerXid, receiptCount }];
            } else if (sql.includes("set_config")) {
              expect(params).toEqual([identity.deployment]);
            } else if (sql.includes("revoke_authority_permit")) {
              expect(role).toBe("vera_authority_state_owner");
              expect(params).toEqual([op, 1]);
              revokeCalls++;
              if (revoked) {
                local = "aborted";
                changed = true;
              }
              rows = [{ revoked }];
            } else if (sql.includes("AS unchanged")) {
              expect(role).toBe("vera_catalog_owner");
              expect(params).toEqual([JSON.stringify(actions)]);
              expect(sql).toContain("m.version=(a->>'generation')::integer");
              expect(sql).toContain(
                "u.admission_generation=(a->>'generation')::bigint",
              );
              expect(sql).toContain("t.last_version<m.version");
              canonicalChecks++;
              rows = [{ unchanged }];
            } else if (sql === "COMMIT") {
              if (changed) {
                permit = local;
                commits++;
              }
              if (changed && uncertainCommit)
                return Promise.reject(new Error("commit acknowledgement lost"));
            } else if (!/^(BEGIN |SET LOCAL )/u.test(sql))
              throw new Error("unexpected maintenance SQL: " + sql);
            return Promise.resolve({ rows: rows as Row[] });
          },
        });
      };
      const run = () =>
        reconcilePendingAuthority({
          gate,
          closed,
          journal,
          original,
          operatorLogin: "operator",
          connectMaintenance,
        });
      async function refuses() {
        await expect(run()).rejects.toThrow();
        const current = await journal.verify();
        expect(current.head).toBe(checkpoint.head);
        expect(current.pending.has(op)).toBe(true);
      }
      permit = "missing";
      await refuses();
      permit = "consumed";
      await refuses();
      permit = "pending";
      writerXid = "123";
      await refuses();
      writerXid = null;
      receiptCount = 1;
      await refuses();
      receiptCount = 0;
      revoked = false;
      await refuses();
      revoked = true;
      unchanged = false;
      await refuses();
      unchanged = true;
      roleSwitch = false;
      await refuses();
      expect(commits).toBe(0);
      expect(permit).toBe("pending");
      expect(destroyed).toBe(true);
      roleSwitch = true;
      // Real commit with a lost acknowledgement must not anchor an abort yet.
      uncertainCommit = true;
      await refuses();
      expect(permit).toBe("aborted");
      expect(commits).toBe(1);
      expect(destroyed).toBe(true);
      uncertainCommit = false;
      const priorRevokes = revokeCalls;
      await expect(run()).resolves.toEqual({ reconciled: op });
      expect(revokeCalls).toBe(priorRevokes);
      expect(canonicalChecks).toBe(3);
      const latest = await journal.verify();
      expect(latest.pending.size).toBe(0);
      expect(latest.records.at(-1)?.action).toEqual({
        kind: "receipt-aborted",
        op,
        proof: {
          op,
          deployment: identity.deployment,
          sequence: checkpoint.sequence,
          hash: checkpoint.head,
          epoch: 1,
          actions,
          database: identity.database,
          fenceOperation: closed.operation,
          fenceEpoch: 2,
          state: "aborted",
          writerXid: null,
          receiptCount: 0,
          beforeStateVerified: true,
        },
      });
      expect(planDenialReplay(baseline, latest).denies).toEqual([]);
      const row = {
        op,
        deployment: identity.deployment,
        sequence: String(checkpoint.sequence),
        hash: checkpoint.head,
        epoch: "1",
        actions,
        state: "aborted",
        writerXid: null,
        receiptCount: 0,
        proof: null,
      };
      expect(() =>
        assertOriginalReceiptInventory(baseline, latest, [row]),
      ).not.toThrow();
      expect(() =>
        assertOriginalReceiptInventory(baseline, latest, [
          { ...row, receiptCount: 1 },
        ]),
      ).toThrow();
      expect(() =>
        assertOriginalReceiptInventory(baseline, latest, [
          { ...row, state: "consumed", writerXid: "1" },
        ]),
      ).toThrow();
      await expect(
        gate.admit({ ...identity, epoch: 2 }, "research", "http"),
      ).rejects.toThrow();
    } finally {
      for (const path of [root, primary, independent])
        await rm(path, { recursive: true, force: true });
    }
  },
);

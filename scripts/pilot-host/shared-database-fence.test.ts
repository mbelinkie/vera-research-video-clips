import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import type { AdmissionFence } from "./shared-admission-fence.ts";
import {
  closeSharedDatabase,
  verifySharedDatabaseClosed,
  type DatabaseFenceConnection,
} from "./shared-database-fence.ts";
import { fencedRoles } from "./shared-maintenance.ts";

const closed: AdmissionFence = {
  format: 1,
  mode: "closed",
  deployment: randomUUID(),
  epoch: 2,
  operation: randomUUID(),
  database: {
    systemIdentifier: "123456789",
    databaseOid: "17000",
    databaseName: "synthetic",
  },
};
class FakeControl implements DatabaseFenceConnection {
  readonly commands: { sql: string; values?: unknown[] }[] = [];
  identity = {
    ...closed.database,
    sessionUser: "operator",
    currentUser: "operator",
    operator: true,
  };
  inventory = fencedRoles.map((name) => ({
    name,
    safe: true,
    isolated: true,
    canLogin: true,
    canConnect: true,
  }));
  sessions: { pid: number; databaseOid: string; role: string }[] = [];
  prepared = 0;
  ineffectiveRevoke = false;
  terminationFails = false;
  failAlter = false;
  release() {}
  async query<Row extends Record<string, unknown>>(
    sql: string,
    values?: unknown[],
  ): Promise<{ rows: Row[] }> {
    this.commands.push({ sql, ...(values && { values }) });
    let rows: unknown[] = [];
    if (sql.includes("pg_control_system")) rows = [this.identity];
    else if (sql.includes("has_database_privilege")) rows = this.inventory;
    else if (sql.includes("pg_terminate_backend")) {
      rows = this.sessions
        .filter((s) => s.databaseOid === values?.[0])
        .map((s) => ({ pid: s.pid, terminated: !this.terminationFails }));
      if (!this.terminationFails)
        this.sessions = this.sessions.filter(
          (s) => s.databaseOid !== values?.[0],
        );
    } else if (sql.includes("pg_stat_activity")) rows = this.sessions;
    else if (sql.includes("pg_prepared_xacts"))
      rows = [{ count: this.prepared }];
    else if (sql.startsWith("ALTER ROLE")) {
      if (this.failAlter) throw new Error("operator refusal");
      const name = sql.split('"')[1];
      this.inventory = this.inventory.map((r) => ({
        ...r,
        canLogin: r.name === name ? false : r.canLogin,
      }));
    } else if (sql.startsWith("REVOKE CONNECT") && !this.ineffectiveRevoke)
      this.inventory = this.inventory.map((r) => ({ ...r, canConnect: false }));
    return { rows: rows as Row[] };
  }
}

it("fences every dedicated role and verifies exact target, effective CONNECT and drained sessions", async () => {
  const db = new FakeControl();
  db.sessions = [
    {
      pid: 123,
      databaseOid: closed.database.databaseOid,
      role: fencedRoles[0],
    },
  ];
  const proof = await closeSharedDatabase(db, closed, "operator");
  expect(proof.database).toEqual(closed.database);
  expect(proof.roles).toHaveLength(3);
  expect(
    proof.roles.every((r) => !r.canLogin && !r.canConnect && r.backends === 0),
  ).toBe(true);
  expect(
    db.commands.find((c) => c.sql.startsWith("REVOKE CONNECT"))?.sql,
  ).toContain("FROM PUBLIC");
  expect(
    db.commands.filter((c) => c.sql.startsWith("ALTER ROLE")),
  ).toHaveLength(3);
  expect(
    db.commands.find((c) => c.sql.includes("pg_terminate_backend"))?.values,
  ).toEqual([closed.database.databaseOid, [...fencedRoles]]);
  expect(await verifySharedDatabaseClosed(db, closed, "operator")).toEqual(
    proof,
  );
});

it("refuses wrong target, inherited privileges, foreign sessions, incomplete drain and partial stop", async () => {
  const wrong = new FakeControl();
  wrong.identity.databaseOid = "17001";
  await expect(
    closeSharedDatabase(wrong, closed, "operator"),
  ).rejects.toThrow();
  expect(wrong.commands.some((c) => c.sql.startsWith("ALTER ROLE"))).toBe(
    false,
  );
  const inherited = new FakeControl();
  inherited.inventory[0]!.isolated = false;
  await expect(
    closeSharedDatabase(inherited, closed, "operator"),
  ).rejects.toThrow();
  const foreign = new FakeControl();
  foreign.sessions = [{ pid: 123, databaseOid: "17001", role: fencedRoles[0] }];
  await expect(
    closeSharedDatabase(foreign, closed, "operator"),
  ).rejects.toThrow();
  expect(
    foreign.commands.some(
      (c) =>
        c.sql.startsWith("ALTER ROLE") ||
        c.sql.includes("pg_terminate_backend"),
    ),
  ).toBe(false);
  const effective = new FakeControl();
  effective.ineffectiveRevoke = true;
  await expect(
    closeSharedDatabase(effective, closed, "operator"),
  ).rejects.toThrow();
  const prepared = new FakeControl();
  prepared.prepared = 1;
  await expect(
    closeSharedDatabase(prepared, closed, "operator"),
  ).rejects.toThrow();
  const remaining = new FakeControl();
  remaining.terminationFails = true;
  remaining.sessions = [
    {
      pid: 123,
      databaseOid: closed.database.databaseOid,
      role: fencedRoles[0],
    },
  ];
  await expect(
    closeSharedDatabase(remaining, closed, "operator"),
  ).rejects.toThrow();
  const partial = new FakeControl();
  partial.failAlter = true;
  await expect(
    closeSharedDatabase(partial, closed, "operator"),
  ).rejects.toThrow("operator refusal");
  expect(partial.commands.at(-1)?.sql).toBe("ROLLBACK");
  for (const db of [
    wrong,
    inherited,
    foreign,
    effective,
    prepared,
    remaining,
    partial,
  ])
    expect(
      db.commands.some(
        (c) =>
          /GRANT CONNECT|\bLOGIN$/u.test(c.sql) && !c.sql.endsWith("NOLOGIN"),
      ),
    ).toBe(false);
});

import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import {
  authorityBrokerRole,
  authorityPermitDatabase,
} from "./authority-broker.ts";
import type { ReceiptKey } from "./authority-receipts.ts";
import type { AdmissionIdentity } from "./shared-admission-fence.ts";

const identity: AdmissionIdentity = {
  deployment: randomUUID(),
  epoch: 3,
  database: {
    systemIdentifier: "123456789",
    databaseOid: "10001",
    databaseName: "synthetic",
  },
};
const key: ReceiptKey = {
  op: randomUUID(),
  deployment: identity.deployment,
  epoch: identity.epoch,
  sequence: 2,
  hash: "a".repeat(64),
  actions: [
    {
      kind: "member-remove",
      project: randomUUID(),
      user: randomUUID(),
      generation: 1,
      priorRole: "editor",
    },
  ],
};

function fixture(
  overrides: Record<string, unknown> = {},
  failIdentity = false,
) {
  const events: string[] = [];
  const release: boolean[] = [];
  const database = authorityPermitDatabase(identity, async () => ({
    async query<Row extends Record<string, unknown>>(
      sql: string,
      values?: unknown[],
    ) {
      if (sql.includes("pg_control_system")) {
        events.push("attest");
        if (failIdentity) throw new Error("permission denied");
        return {
          rows: [
            {
              login: authorityBrokerRole,
              role: authorityBrokerRole,
              name: identity.database.databaseName,
              oid: identity.database.databaseOid,
              systemIdentifier: identity.database.systemIdentifier,
              isolation: "read committed",
              ...overrides,
            } as unknown as Row,
          ],
        };
      }
      if (sql.includes("set_config('vera.authority_deployment'")) {
        expect(values).toEqual([identity.deployment]);
        events.push("deployment");
      } else if (sql.includes("register_authority_permit"))
        events.push("register");
      else events.push(sql);
      return { rows: [] };
    },
    release(destroy = false) {
      release.push(destroy);
    },
  }));
  return { database, events, release };
}

it("attests the exact physical broker session before fixed SQL and commits before release", async () => {
  const f = fixture();
  await f.database.register(key);
  expect(f.events).toEqual([
    "BEGIN ISOLATION LEVEL READ COMMITTED",
    "SET LOCAL statement_timeout = '5s'",
    "SET LOCAL lock_timeout = '2s'",
    "SET LOCAL idle_in_transaction_session_timeout = '10s'",
    "attest",
    "deployment",
    "register",
    "COMMIT",
  ]);
  expect(f.release).toEqual([false]);
});

it("rejects wrong cluster, identity, isolation or unavailable attestation before permit SQL", async () => {
  for (const override of [
    { systemIdentifier: "987654321" },
    { oid: "10002" },
    { name: "other" },
    { login: "vera_catalog_runtime" },
    { role: "vera_catalog_runtime" },
    { isolation: "repeatable read" },
  ]) {
    const f = fixture(override);
    await expect(f.database.register(key)).rejects.toThrow();
    expect(f.events).not.toContain("deployment");
    expect(f.events).not.toContain("register");
    expect(f.events).not.toContain("COMMIT");
    expect(f.release).toEqual([true]);
  }
  const f = fixture({}, true);
  await expect(f.database.register(key)).rejects.toThrow();
  expect(f.events).not.toContain("register");
  expect(f.release).toEqual([true]);
});

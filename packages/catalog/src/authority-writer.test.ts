import { describe, expect, it } from "vitest";
import type { CloudDatabase } from "@research-video/db-cloud";
import {
  withAuthorityWriter,
  type CatalogAuthorityBroker,
  type ExactAuthorityAction,
} from "./authority-writer.ts";

const op = "00000000-0000-4000-8000-000000000001";
const actions: ExactAuthorityAction[] = [
  {
    kind: "member-remove",
    project: op,
    user: op,
    generation: 1,
    priorRole: "editor",
  },
];

function fixture(
  options: {
    isolation?: string;
    commitFails?: boolean;
    beginFails?: boolean;
    completeFails?: boolean;
  } = {},
) {
  const events: string[] = [];
  const db: CloudDatabase = {
    async query<Row extends Record<string, unknown>>(
      sql: string,
      values?: readonly unknown[],
    ) {
      if (sql.includes("transaction_isolation")) {
        events.push("isolation");
        return {
          rows: [
            { isolation: options.isolation ?? "read committed" },
          ] as unknown as Row[],
        };
      }
      expect(sql).toContain("vera.authority_op");
      expect(values).toEqual([op]);
      events.push("selector");
      return { rows: [] };
    },
    async execute() {},
    async close() {},
    async transaction<Result>(action: () => Promise<Result>) {
      events.push("transaction");
      try {
        const result = await action();
        events.push("commit");
        if (options.commitFails) throw new Error("commit uncertain");
        return result;
      } catch (error) {
        events.push("rollback attempt");
        throw error;
      }
    },
  };
  const broker: CatalogAuthorityBroker = {
    async begin(denials) {
      expect(denials).toEqual(actions);
      events.push("begin");
      if (options.beginFails) throw new Error("permit refused");
      return op;
    },
    async complete(selector) {
      expect(selector).toBe(op);
      events.push("complete");
      if (options.completeFails) throw new Error("receipt unavailable");
    },
    async writerFailed(selector) {
      expect(selector).toBe(op);
      events.push("writerFailed");
    },
  };
  const run = () =>
    withAuthorityWriter(db, broker, async (prepare) => {
      events.push("locked");
      await prepare(actions);
      events.push("DML");
      return "result";
    });
  return { db, broker, events, run };
}

describe("shared authority writer", () => {
  it("prepares under the locks and completes only after commit", async () => {
    const f = fixture();
    await expect(f.run()).resolves.toBe("result");
    expect(f.events).toEqual([
      "transaction",
      "isolation",
      "locked",
      "begin",
      "selector",
      "DML",
      "commit",
      "complete",
    ]);
  });

  it("never acknowledges uncertain commit or missing receipt", async () => {
    const uncertain = fixture({ commitFails: true });
    await expect(uncertain.run()).rejects.toThrow("commit uncertain");
    expect(uncertain.events.slice(-3)).toEqual([
      "commit",
      "rollback attempt",
      "writerFailed",
    ]);
    expect(uncertain.events).not.toContain("complete");
    const missing = fixture({ completeFails: true });
    await expect(missing.run()).rejects.toThrow("receipt unavailable");
    expect(missing.events.slice(-2)).toEqual(["commit", "complete"]);
  });

  it("refuses before mutation when isolation or permit is invalid", async () => {
    const isolation = fixture({ isolation: "repeatable read" });
    await expect(isolation.run()).rejects.toThrow("READ COMMITTED");
    expect(isolation.events).not.toContain("locked");
    const denied = fixture({ beginFails: true });
    await expect(denied.run()).rejects.toThrow("permit refused");
    expect(denied.events).not.toContain("DML");
  });

  it("rejects multiple partial permits and preserves standalone behavior", async () => {
    const f = fixture();
    await expect(
      withAuthorityWriter(f.db, f.broker, async (prepare) => {
        await prepare(actions);
        await prepare(actions);
      }),
    ).rejects.toThrow("one complete");
    expect(f.events.slice(-2)).toEqual(["rollback attempt", "writerFailed"]);
    f.events.length = 0;
    await withAuthorityWriter(f.db, undefined, async (prepare) =>
      prepare(actions),
    );
    expect(f.events).toEqual(["transaction", "commit"]);
  });
});

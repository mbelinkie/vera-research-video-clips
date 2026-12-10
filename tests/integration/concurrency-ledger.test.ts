import { describe, expect, it } from "vitest";
import {
  reconcileLedger,
  seededRandom,
  type LedgerEvent,
  type LedgerRecord,
} from "../e2e/concurrency-ledger.ts";
const one: LedgerRecord = {
  kind: "item",
  id: "one",
  version: 1,
  value: "first",
  topics: ["a"],
};
const two = { ...one, version: 2, value: "second", topics: ["b"] };
const created: LedgerEvent = {
  actor: "alice",
  intent: "key",
  at: 1,
  outcome: "created",
  status: 201,
  record: one,
};
const updated: LedgerEvent = {
  actor: "bob",
  intent: "edit",
  at: 0,
  outcome: "updated",
  status: 200,
  expectedVersion: 1,
  record: two,
};
describe("concurrency ledger", () => {
  it("accepts superseded values, out-of-order responses and exact replay", () => {
    expect(
      reconcileLedger(
        [],
        [updated, created, { ...created, outcome: "replayed" }],
        [two],
      ),
    ).toEqual({ records: 1, acknowledgements: 3 });
  });
  it("rejects missing, duplicate, unexplained and altered persisted records", () => {
    for (const actual of [
      [],
      [one, one],
      [one, { ...one, id: "unexpected" }],
      [{ ...one, value: "lost" }],
      [{ ...one, topics: [] }],
    ])
      expect(() => reconcileLedger([], [created], actual)).toThrow();
  });
  it("rejects duplicated creation, skipped versions and unacknowledged replay", () => {
    for (const events of [
      [created, created],
      [created, { ...updated, expectedVersion: 2 }],
      [{ ...created, outcome: "replayed" as const }],
    ])
      expect(() => reconcileLedger([], events, [two])).toThrow();
  });
  it("requires an explicit conflict and rejects reuse of an unknown identity", () => {
    expect(() =>
      reconcileLedger(
        [one],
        [
          {
            actor: "bob",
            intent: "stale",
            at: 1,
            outcome: "refused",
            status: 409,
          },
        ],
        [one],
      ),
    ).toThrow();
    expect(() =>
      reconcileLedger([], [{ ...created, outcome: "reused" }], []),
    ).toThrow();
    expect(
      reconcileLedger(
        [one],
        [
          {
            actor: "bob",
            intent: "stale",
            at: 1,
            outcome: "refused",
            status: 409,
            reason: "changed by alice",
          },
        ],
        [one],
      ).records,
    ).toBe(1);
  });
  it("repeats a seeded schedule", () => {
    const a = seededRandom(274),
      b = seededRandom(274);
    expect(Array.from({ length: 20 }, a)).toEqual(
      Array.from({ length: 20 }, b),
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  acknowledgeArrivals,
  arrivalPage,
  arrivalText,
  exactImportItems,
  groupedArrivalView,
  scrollAnchorCandidates,
  scrollAnchorDelta,
  observeArrivals,
  selectedCatalogItem,
  selectedSnapshotItem,
  type ArrivalRecord,
} from "./research-arrivals.ts";

const record = (
  id: string,
  actor = "bob",
  time = 1,
  hidden = false,
): ArrivalRecord => ({
  id,
  actor,
  createdAt: new Date(time * 1000).toISOString(),
  hidden,
});
describe("scoped live arrivals", () => {
  it("baselines silently, reports only new other-member identities and retains new marks after Show", () => {
    const base = observeArrivals(
      undefined,
      [record("old"), record("hidden", "bob", 1, true)],
      "alice",
    );
    expect(base.pending.size).toBe(0);
    const next = observeArrivals(
      base,
      [
        record("new1", "bob", 3),
        record("new2", "carol", 3),
        record("own", "alice", 3),
        record("old", "bob", 4),
        record("hidden", "bob", 1),
        record("missed-old", "bob", 0),
        { ...record("unknown", "bob", 3), actor: null },
      ],
      "alice",
    );
    expect([...next.pending.keys()]).toEqual(["new1", "new2"]);
    expect(
      arrivalText(
        [...next.pending.values()],
        (id) => ({ bob: "Bob", carol: "Carol" })[id] ?? "",
      ),
    ).toBe("2 new items above · added by Bob and Carol");
    const shown = acknowledgeArrivals(next, ["new1"]);
    expect([...shown.pending.keys()]).toEqual(["new2"]);
    expect(shown.fresh.has("new1")).toBe(true);
    const repeated = observeArrivals(
      shown,
      [record("new1", "bob", 3), record("new2", "carol", 3)],
      "alice",
    );
    expect([...repeated.pending.keys()]).toEqual(["new2"]);
  });
  it("does not reannounce a removed, hidden or edited record; new scope starts silent", () => {
    const base = observeArrivals(undefined, [record("old")], "alice");
    const added = observeArrivals(base, [record("new", "bob", 3)], "alice");
    const hidden = observeArrivals(
      added,
      [record("new", "bob", 3, true)],
      "alice",
    );
    expect(hidden.pending.size).toBe(0);
    const visible = observeArrivals(
      hidden,
      [record("new", "bob", 3), record("old", "bob", 9)],
      "alice",
    );
    expect(visible.pending.size).toBe(0);
    expect(
      observeArrivals(undefined, [record("new", "bob", 3)], "carol").pending
        .size,
    ).toBe(0);
    expect(
      observeArrivals(base, [record("new", "bob", 3)], undefined).pending.size,
    ).toBe(0);
  });
  it("does not mistake a permutation of existing identities for new arrivals", () => {
    const rows = [
      record("a", "bob", 3),
      record("b", "bob", 2),
      record("c", "carol", 1),
    ];
    const base = observeArrivals(undefined, rows, "alice");
    const reordered = observeArrivals(base, [...rows].reverse(), "alice");
    expect(reordered.pending.size).toBe(0);
    expect(reordered.fresh.size).toBe(0);
  });
  it("matches exact operation identity, not same actor/date, and excludes hidden rows", () => {
    const items = [
      { ...record("a"), importOperationId: "op1" },
      { ...record("b"), importOperationId: "op2" },
      { ...record("c"), importOperationId: "op1" },
      { ...record("d", "bob", 1, true), importOperationId: "op1" },
    ];
    expect(exactImportItems(items, "op1").map((r) => r.id)).toEqual(["a", "c"]);
    expect(exactImportItems(items, "")).toEqual([]);
    expect(
      groupedArrivalView(items, {
        operationId: "op1",
        importerName: "Mira Chen",
        originProject: "City Budget 2026",
        dateLabel: "today",
      }),
    ).toEqual({
      ids: ["a", "c"],
      notice: "Mira Chen imported 2 items from City Budget 2026",
      chip: "Imported by Mira Chen · today (2)",
    });
  });
  it("keeps the first visible anchor or its closest surviving neighbor at its own previous offset", () => {
    const before = [
      { id: "above", top: -200, bottom: -100 },
      { id: "anchor", top: -20, bottom: 80 },
      { id: "next", top: 80, bottom: 180 },
    ];
    const candidates = scrollAnchorCandidates(before, 0, 200);
    expect(candidates.map((r) => r.id)).toEqual(["anchor", "next", "above"]);
    expect(
      scrollAnchorDelta(candidates, [{ id: "anchor", top: 100, bottom: 200 }]),
    ).toBe(120);
    expect(
      scrollAnchorDelta(candidates, [{ id: "next", top: 120, bottom: 220 }]),
    ).toBe(40);
    expect(
      scrollAnchorDelta(candidates, [{ id: "other", top: 0, bottom: 100 }]),
    ).toBeUndefined();
    expect(scrollAnchorCandidates(before, 300, 400)).toEqual([]);
  });
  it("targets the exact visible result page and pins the selected record across page churn", () => {
    expect(
      arrivalPage(
        [
          record("hidden", "bob", 1, true),
          record("a"),
          record("b"),
          record("target"),
        ],
        "target",
        2,
      ),
    ).toBe(1);
    expect(arrivalPage([record("a")], "target", 2)).toBeUndefined();
    const old = { id: "selected", version: 1 };
    const newer = { id: "selected", version: 2 };
    expect(
      selectedCatalogItem(
        [{ id: "new", version: 1 }],
        [old],
        "selected",
        newer,
      ),
    ).toBe(newer);
    expect(selectedCatalogItem(undefined, [old], "selected")).toBe(old);
    expect(selectedCatalogItem([newer], [], "selected")).toBe(newer);
    expect(
      selectedCatalogItem(undefined, [], "selected", {
        id: "other",
        version: 9,
      }),
    ).toBeUndefined();
  });
});

it("uses complete snapshot membership and same-version visibility for pinned detail without loading a full catalog", () => {
  const page = { id: "a", version: 1, hidden: false, body: "page" };
  const hidden = { ...page, hidden: true, body: "detail" };
  const visibleIdentity = { id: "a", version: 1, hidden: false };
  expect(selectedSnapshotItem([], [visibleIdentity], "a", page)).toBe(page);
  expect(
    selectedSnapshotItem(
      [page],
      [{ ...visibleIdentity, hidden: true }],
      "a",
      hidden,
    ),
  ).toBe(hidden);
  expect(
    selectedSnapshotItem([page], [{ ...visibleIdentity, hidden: true }], "a"),
  ).toBe(page);
  expect(
    selectedSnapshotItem(
      [],
      [{ ...visibleIdentity, version: 2 }],
      "a",
      undefined,
      page,
    ),
  ).toBe(page);
  expect(selectedSnapshotItem([page], [], "a", hidden)).toBeUndefined();
  expect(
    selectedSnapshotItem([page], [{ ...visibleIdentity, version: 2 }], "a", {
      ...page,
      version: 2,
    }),
  ).toMatchObject({ version: 2 });
});

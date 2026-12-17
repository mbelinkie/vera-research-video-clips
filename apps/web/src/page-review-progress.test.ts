import { describe, expect, it } from "vitest";
import {
  derivePageReviewProgress,
  type PageReviewDecision,
} from "./page-review-progress.ts";

const earlier = Object.freeze([
  Object.freeze({ id: "third", kind: "text", outcome: "proposed" }),
  Object.freeze({ id: "first", kind: "box" }),
  Object.freeze({ id: "second", kind: "text" }),
  Object.freeze({ id: "fourth", kind: "box" }),
]);

describe("Page recapture review progress", () => {
  it("counts explicit choices in earlier-region order, not decision order", () => {
    const decisions = new Map<string, PageReviewDecision>([
      ["fourth", "redraw"],
      ["second", "accept"],
      ["first", "remove"],
    ]);
    const before = [...decisions];
    expect(derivePageReviewProgress(earlier, decisions)).toEqual({
      total: 4,
      completed: 3,
      unresolvedRegionIds: ["third"],
      rows: [
        { regionId: "third", decision: null },
        { regionId: "first", decision: "remove" },
        { regionId: "second", decision: "accept" },
        { regionId: "fourth", decision: "redraw" },
      ],
      allDecided: false,
    });
    expect([...decisions]).toEqual(before);
  });

  it("does not decide a proposed region, and keeps unresolved IDs ordered", () => {
    expect(
      derivePageReviewProgress(
        earlier,
        new Map<string, PageReviewDecision>([["first", "remove"]]),
      ),
    ).toMatchObject({
      total: 4,
      completed: 1,
      unresolvedRegionIds: ["third", "second", "fourth"],
      allDecided: false,
    });
    expect(derivePageReviewProgress(earlier, new Map())).toEqual({
      total: 4,
      completed: 0,
      unresolvedRegionIds: ["third", "first", "second", "fourth"],
      rows: earlier.map(({ id }) => ({ regionId: id, decision: null })),
      allDecided: false,
    });
  });

  it("recomputes on replacement, completion and clearing of a choice", () => {
    const decisions = new Map<string, PageReviewDecision>([
      ["first", "remove"],
      ["second", "accept"],
      ["fourth", "redraw"],
    ]);
    const incomplete = derivePageReviewProgress(earlier, decisions);
    expect(incomplete.allDecided).toBe(false);
    decisions.set("third", "accept");
    const original = derivePageReviewProgress(earlier, decisions);
    expect(original).toMatchObject({
      total: 4,
      completed: 4,
      unresolvedRegionIds: [],
      allDecided: true,
    });
    decisions.set("third", "remove");
    const changed = derivePageReviewProgress(earlier, decisions);
    expect(changed.rows[0]).toEqual({ regionId: "third", decision: "remove" });
    expect(changed.completed).toBe(4);
    expect(changed.allDecided).toBe(true);
    decisions.delete("third");
    expect(derivePageReviewProgress(earlier, decisions)).toEqual(incomplete);
    expect(original.rows[0]?.decision).toBe("accept");
    expect(original.allDecided).toBe(true);
    expect(incomplete.rows[0]?.decision).toBeNull();
  });

  it("ignores stale IDs without adding rows or masking missing decisions", () => {
    const stale = new Map<string, PageReviewDecision>([
      ["old-a", "accept"],
      ["old-b", "remove"],
      ["old-c", "redraw"],
      ["old-d", "remove"],
    ]);
    expect(derivePageReviewProgress(earlier, stale)).toMatchObject({
      total: 4,
      completed: 0,
      unresolvedRegionIds: ["third", "first", "second", "fourth"],
      allDecided: false,
    });
    stale.set("second", "accept");
    const before = [...stale];
    const progress = derivePageReviewProgress(earlier, stale);
    expect(progress.completed).toBe(1);
    expect(progress.rows.map((r) => r.regionId)).toEqual([
      "third",
      "first",
      "second",
      "fourth",
    ]);
    expect(progress.unresolvedRegionIds).toEqual(["third", "first", "fourth"]);
    expect(progress.allDecided).toBe(false);
    expect([...stale]).toEqual(before);
  });

  it("has no outstanding decisions for zero earlier regions", () => {
    const expected = {
      total: 0,
      completed: 0,
      unresolvedRegionIds: [],
      rows: [],
      allDecided: true,
    };
    expect(derivePageReviewProgress([], new Map())).toEqual(expected);
    expect(
      derivePageReviewProgress(
        [],
        new Map<string, PageReviewDecision>([["stale", "remove"]]),
      ),
    ).toEqual(expected);
  });

  it("does not mistake truthy proposal or draft data for explicit choices", () => {
    for (const invalid of ["proposed", "keep_old", "draft", {}, true, null]) {
      const decisions = new Map([["third", invalid]]) as unknown as ReadonlyMap<
        string,
        PageReviewDecision
      >;
      expect(derivePageReviewProgress(earlier, decisions)).toMatchObject({
        completed: 0,
        allDecided: false,
        unresolvedRegionIds: ["third", "first", "second", "fourth"],
        rows: earlier.map(({ id }) => ({ regionId: id, decision: null })),
      });
    }
  });

  it("uses the supplied group/region order when flattened by the caller", () => {
    const groups = [
      { id: "g2", regions: [{ id: "r9" }, { id: "r2" }] },
      { id: "g1", regions: [] },
      { id: "g3", regions: [{ id: "r1" }] },
    ];
    const result = derivePageReviewProgress(
      groups.flatMap((g) => g.regions),
      new Map<string, PageReviewDecision>([["r2", "remove"]]),
    );
    expect(result.rows.map((row) => row.regionId)).toEqual(["r9", "r2", "r1"]);
    expect(result.unresolvedRegionIds).toEqual(["r9", "r1"]);
    expect(result.completed).toBe(1);
  });
});

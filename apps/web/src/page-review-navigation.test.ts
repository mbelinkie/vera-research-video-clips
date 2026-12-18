import { describe, expect, it } from "vitest";
import { nextUnresolvedRegionId } from "./page-review-navigation.ts";

const a = "10000000-0000-4000-8000-000000000001";
const b = "10000000-0000-4000-8000-000000000002";
const c = "10000000-0000-4000-8000-000000000003";
const d = "10000000-0000-4000-8000-000000000004";
const stale = "10000000-0000-4000-8000-000000000005";

// Deliberately not UUID order: this is the actual rendered review order.
const order = Object.freeze([c, a, d, b]);

describe("next unresolved Page review region", () => {
  it("uses rail order, skips resolved rows and starts after a resolved current row", () => {
    expect(nextUnresolvedRegionId(order, c, [b, d])).toBe(d);
    expect(nextUnresolvedRegionId(order, a, [b, d])).toBe(d);
    expect(nextUnresolvedRegionId(order, d, [d, b])).toBe(b);
  });

  it("wraps once and returns the first unresolved region in rail order", () => {
    expect(nextUnresolvedRegionId(order, b, [a, c])).toBe(c);
    expect(nextUnresolvedRegionId(order, d, [a])).toBe(a);
    expect(nextUnresolvedRegionId(order, b, [d, a])).toBe(a);
  });

  it("starts at the beginning for absent or stale current IDs", () => {
    for (const current of [undefined, null, stale]) {
      expect(nextUnresolvedRegionId(order, current, [a, c])).toBe(c);
      expect(nextUnresolvedRegionId(order, current, [b, a])).toBe(a);
    }
  });

  it("ignores stale unresolved IDs and duplicate entries", () => {
    expect(nextUnresolvedRegionId(order, a, [stale, b, b])).toBe(b);
    expect(nextUnresolvedRegionId(order, stale, [stale, d])).toBe(d);
    expect(nextUnresolvedRegionId(order, a, [stale])).toBeUndefined();
    expect(nextUnresolvedRegionId(order, stale, [stale])).toBeUndefined();
  });

  it("returns no target when all ordered regions are resolved or none exist", () => {
    expect(nextUnresolvedRegionId(order, c, [])).toBeUndefined();
    expect(nextUnresolvedRegionId(order, undefined, [])).toBeUndefined();
    expect(nextUnresolvedRegionId([], undefined, [])).toBeUndefined();
    expect(nextUnresolvedRegionId([], stale, [stale])).toBeUndefined();
  });

  it("considers the current unresolved row last in one full cycle", () => {
    expect(nextUnresolvedRegionId(order, a, [a])).toBe(a);
    expect(nextUnresolvedRegionId(order, a, [a, c])).toBe(c);
    expect(nextUnresolvedRegionId([a], a, [a])).toBe(a);
    expect(nextUnresolvedRegionId([a], undefined, [a])).toBe(a);
    expect(nextUnresolvedRegionId([a], a, [])).toBeUndefined();
  });

  it("uses the supplied order and current position again when the rows change", () => {
    const reordered = Object.freeze([b, d, c, a]);
    const remaining = Object.freeze([b, d]);
    expect(nextUnresolvedRegionId(order, a, remaining)).toBe(d);
    expect(nextUnresolvedRegionId(reordered, a, remaining)).toBe(b);
    expect(nextUnresolvedRegionId([d, b], a, remaining)).toBe(d);
    expect(reordered).toEqual([b, d, c, a]);
  });

  it("uses fresh unresolved inputs after decisions change and never mutates them", () => {
    const initial = Object.freeze([b, d, stale]);
    expect(nextUnresolvedRegionId(order, a, initial)).toBe(d);
    const afterDecision = Object.freeze([b, stale]);
    expect(nextUnresolvedRegionId(order, d, afterDecision)).toBe(b);
    expect(nextUnresolvedRegionId(order, b, [stale])).toBeUndefined();
    expect(nextUnresolvedRegionId(order, b, initial)).toBe(d);
    expect(order).toEqual([c, a, d, b]);
    expect(initial).toEqual([b, d, stale]);
    expect(afterDecision).toEqual([b, stale]);
  });
});

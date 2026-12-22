import { describe, expect, it } from "vitest";
import type { SourceSearchCandidate } from "@research-video/contracts";
import {
  appendPage,
  candidateKey,
  customUploadBounds,
  togglePick,
} from "./youtube-search-state.ts";

function candidate(id: string): SourceSearchCandidate {
  return {
    sourceIdentity: {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: id,
      canonicalUrl: "https://www.youtube.com/watch?v=" + id,
    },
    title: id,
    availability: "available",
    provenance: { provider: "youtube", resultPosition: 0 },
  };
}

describe("local calendar search bounds", () => {
  it("allows blank and one-sided bounds, including the complete last local day", () => {
    expect(customUploadBounds("", "")).toEqual({ ok: true });
    expect(customUploadBounds("2024-02-29", "")).toEqual({
      ok: true,
      publishedAfter: new Date(2024, 1, 29).toISOString(),
    });
    expect(customUploadBounds("", "2024-02-29")).toEqual({
      ok: true,
      publishedBefore: new Date(
        new Date(2024, 2, 1).getTime() - 1,
      ).toISOString(),
    });
  });
  it("uses calendar days through spring and fall clock changes", () => {
    for (const [month, day] of [
      [3, 10],
      [11, 3],
    ] as const) {
      const value = `2024-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
      expect(customUploadBounds(value, value)).toEqual({
        ok: true,
        publishedAfter: new Date(2024, month - 1, day).toISOString(),
        publishedBefore: new Date(
          new Date(2024, month - 1, day + 1).getTime() - 1,
        ).toISOString(),
      });
    }
  });
  it("rejects invalid and reversed days", () => {
    for (const invalid of [
      "2023-02-29",
      "2024-13-01",
      "2024-04-31",
      "2024-02-00",
      "2024-02-29\n",
      "2024-2-29",
    ]) {
      expect(customUploadBounds(invalid, "").ok).toBe(false);
      expect(customUploadBounds("", invalid).ok).toBe(false);
    }
    expect(customUploadBounds("2024-03-01", "2024-02-29").ok).toBe(false);
  });
});

describe("search picks and pages", () => {
  const a = candidate("AAAAAAAAAAA"),
    b = candidate("BBBBBBBBBBB"),
    c = candidate("CCCCCCCCCCC");
  it("preserves first result order and metadata across overlapping pages", () => {
    expect(appendPage([a, b], [{ ...b, title: "changed" }, c, a])).toEqual([
      a,
      b,
      c,
    ]);
  });
  it("retains picks across disjoint pages and can remove an off-page pick", () => {
    const first = togglePick(new Map(), a);
    const both = togglePick(first, b);
    const three = togglePick(both, c);
    expect([...three.values()]).toEqual([a, b, c]);
    expect([...togglePick(three, a).values()]).toEqual([b, c]);
    expect([...first.keys()]).toEqual([candidateKey(a)]);
  });
  it("does not select existing or unavailable results but permits removing an existing pick", () => {
    expect(togglePick(new Map(), { ...a, inProject: true }).size).toBe(0);
    expect(
      togglePick(new Map(), { ...a, availability: "unavailable" }).size,
    ).toBe(0);
    expect(
      togglePick(togglePick(new Map(), a), { ...a, inProject: true }).size,
    ).toBe(0);
  });
});

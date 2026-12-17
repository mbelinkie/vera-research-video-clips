import type { PageRegion } from "@research-video/contracts/page-revision";
import { describe, expect, it } from "vitest";
import { proposePageAnchors } from "./page-anchor-proposals.ts";

function region(id: string, start: number, end: number): PageRegion {
  return {
    id,
    kind: "text",
    shape: "lines",
    box: { x: 0, y: 0, width: 50, height: 40 },
    lineBoxes: [{ x: 10, y: 10, width: 30, height: 20 }],
    wordRange: { start, end },
  };
}

const proposed = (regionId: string, start: number, end: number) => ({
  regionId,
  outcome: "proposed",
  wordRange: { start, end },
});
const missing = (regionId: string) => ({ regionId, outcome: "missing" });
const ambiguous = (regionId: string) => ({ regionId, outcome: "ambiguous" });

describe("replacement Page anchor proposals", () => {
  it("proposes shifted positions in flattened saved order, preserving frozen inputs", () => {
    const first = region("first", 2, 3);
    const second = { ...region("second", 0, 0), shape: "box" as const };
    const groups = [
      { id: "g1", regions: [first, region("gone", 4, 4)] },
      { id: "g2", regions: [second, region("repeated", 1, 1)] },
    ];
    const regions = groups.flatMap((group) => group.regions);
    const before = structuredClone(groups);
    for (const group of groups) {
      for (const saved of group.regions) {
        Object.freeze(saved.wordRange);
        Object.freeze(saved.box);
        for (const line of saved.lineBoxes!) Object.freeze(line);
        Object.freeze(saved.lineBoxes);
        Object.freeze(saved);
      }
      Object.freeze(group.regions);
      Object.freeze(group);
    }
    Object.freeze(groups);
    Object.freeze(regions);
    const previous = "Intro a bright day. Gone";
    const replacement = "New Intro a bright\n\tday. a";
    const result = proposePageAnchors(previous, replacement, regions);
    expect(result).toEqual([
      proposed("first", 3, 4),
      missing("gone"),
      proposed("second", 1, 1),
      ambiguous("repeated"),
    ]);
    expect(groups).toEqual(before);
    expect(proposePageAnchors(previous, replacement, regions)).toEqual(result);
  });

  it("does not choose the first, old-offset or contextual match", () => {
    expect(
      proposePageAnchors("before same after", "before same after other same", [
        region("r", 1, 1),
      ]),
    ).toEqual([ambiguous("r")]);
    expect(
      proposePageAnchors("same", "same other same", [region("r", 0, 0)]),
    ).toEqual([ambiguous("r")]);
  });

  it("counts overlapping whole-token occurrences", () => {
    expect(
      proposePageAnchors("go go", "go go go", [region("r", 0, 1)]),
    ).toEqual([ambiguous("r")]);
  });

  it("allows repeated old text when the new passage is unique", () => {
    expect(
      proposePageAnchors("go stop go", "now go", [
        region("first", 0, 0),
        region("last", 2, 2),
      ]),
    ).toEqual([proposed("first", 1, 1), proposed("last", 1, 1)]);
  });

  it("requires both token boundaries, exact case and punctuation", () => {
    for (const replacement of ["catapult", "bobcat", "Cat", "cat.", ""]) {
      expect(
        proposePageAnchors("cat", replacement, [region("r", 0, 0)]),
      ).toEqual([missing("r")]);
    }
    expect(
      proposePageAnchors("cat", "bobcat catapult cat", [region("r", 0, 0)]),
    ).toEqual([proposed("r", 2, 2)]);
    expect(
      proposePageAnchors("red cat", "infrared cat red catapult", [
        region("r", 0, 1),
      ]),
    ).toEqual([missing("r")]);
  });

  it("allows whitespace reflow but not changed words inside the passage", () => {
    const saved = [region("r", 0, 1)];
    expect(
      proposePageAnchors("  red\tcat ", "\nred\u00a0cat\n", saved),
    ).toEqual([proposed("r", 0, 1)]);
    for (const replacement of ["red big cat", "red", "red dog"]) {
      expect(proposePageAnchors("red cat", replacement, saved)).toEqual([
        missing("r"),
      ]);
    }
  });

  it("counts Unicode tokens without normalizing their spelling", () => {
    expect(
      proposePageAnchors("😀 café 猫", "new 😀\tcafé 猫", [region("r", 1, 2)]),
    ).toEqual([proposed("r", 2, 3)]);
    expect(
      proposePageAnchors("café", "cafe\u0301", [region("r", 0, 0)]),
    ).toEqual([missing("r")]);
  });

  it("refuses absent and invalid ranges and manual boxes", () => {
    const { wordRange: _unused, ...noRange } = region("absent", 0, 0);
    const box: PageRegion = {
      id: "box",
      kind: "box",
      shape: "box",
      box: { x: 1, y: 1, width: 2, height: 2 },
    };
    const regions = [
      noRange,
      box,
      { ...box, id: "box-with-range", wordRange: { start: 0, end: 0 } },
      region("negative", -1, 0),
      region("reverse", 1, 0),
      region("bounds", 0, 1),
      region("start-bounds", 1, 1),
      region("fraction", 0.5, 0.5),
      region("fraction-end", 0, 0.5),
      region("nan", NaN, 0),
      region("infinite", 0, Infinity),
      region(
        "unsafe",
        Number.MAX_SAFE_INTEGER + 1,
        Number.MAX_SAFE_INTEGER + 1,
      ),
    ];
    expect(proposePageAnchors("cat", "cat", regions)).toEqual(
      regions.map(({ id }) => missing(id)),
    );
  });

  it("returns missing for empty snapshots and nothing for empty regions", () => {
    const saved = [region("r", 0, 0)];
    for (const empty of ["", " \t\n"]) {
      expect(proposePageAnchors(empty, "cat", saved)).toEqual([missing("r")]);
      expect(proposePageAnchors("cat", empty, saved)).toEqual([missing("r")]);
    }
    expect(proposePageAnchors("", "", [])).toEqual([]);
    expect(proposePageAnchors("cat", "cat", [])).toEqual([]);
  });

  it("returns fresh ranges even at unchanged positions, with no old geometry or evidence", () => {
    const saved = region("r", 0, 0);
    saved.remap = {
      fromRevision: 1,
      fromRegionId: "old",
      outcome: "remapped",
      evidenceId: "old-evidence",
    };
    const result = proposePageAnchors("cat", "cat", [saved]);
    expect(result).toEqual([proposed("r", 0, 0)]);
    const first = result[0]!;
    if (first.outcome !== "proposed") throw Error("expected proposal");
    expect(first.wordRange).not.toBe(saved.wordRange);
    first.wordRange.start = 7;
    expect(saved.wordRange).toEqual({ start: 0, end: 0 });
    expect(proposePageAnchors("cat", "cat", [saved])).toEqual([
      proposed("r", 0, 0),
    ]);
  });

  it("allows independent overlapping selections, including the final token", () => {
    expect(
      proposePageAnchors("one two three", "new one two three", [
        region("tail", 1, 2),
        region("head", 0, 1),
        region("last", 2, 2),
      ]),
    ).toEqual([
      proposed("tail", 2, 3),
      proposed("head", 1, 2),
      proposed("last", 3, 3),
    ]);
  });
});

import { describe, expect, it } from "vitest";
import {
  actionCoverageProblems,
  type ActionCoverage,
} from "../e2e/fixtures/screenshot-action-coverage.ts";

const visible = (): ActionCoverage => ({
  box: {
    left: 900,
    top: 200,
    right: 1000,
    bottom: 230,
    width: 100,
    height: 30,
  },
  viewport: { width: 1024, height: 768 },
  hitSamples: [true, true, true],
});

describe("whole-window action coverage", () => {
  it("accepts an entirely reachable action", () => {
    expect(actionCoverageProblems(visible())).toEqual([]);
  });

  it("rejects unchanged geometry with an obscured center or edge", () => {
    for (const hitSamples of [
      [true, false, true],
      [false, true, true],
      [true, true, false],
      [false, false, false],
      [],
    ]) {
      expect(actionCoverageProblems({ ...visible(), hitSamples })).toEqual([
        "action interior clipped or occluded",
      ]);
    }
  });

  it("rejects partially off-window and degenerate actions even with successful hit samples", () => {
    for (const box of [
      { ...visible().box, left: -1 },
      { ...visible().box, right: 1025 },
      { ...visible().box, top: -1 },
      { ...visible().box, bottom: 769 },
      { ...visible().box, width: 0 },
      { ...visible().box, height: NaN },
    ]) {
      expect(actionCoverageProblems({ ...visible(), box })).toContain(
        "action outside viewport or empty",
      );
    }
  });
});

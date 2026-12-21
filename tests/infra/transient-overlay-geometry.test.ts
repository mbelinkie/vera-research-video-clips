import { describe, expect, it } from "vitest";
import { overlayPlacementIssues } from "../e2e/fixtures/overlay-geometry.ts";

describe("live transient overlay geometry", () => {
  const viewport = { width: 1024, height: 768 };
  const centered = { x: 272, y: 20, width: 480, height: 728 };
  it("accepts a centered, near-edge dialog and subpixel rounding", () => {
    expect(overlayPlacementIssues(centered, viewport, true)).toEqual([]);
    expect(
      overlayPlacementIssues({ ...centered, x: 272.5 }, viewport, true),
    ).toEqual([]);
  });
  it("rejects a translated dialog even when still fully visible", () => {
    expect(
      overlayPlacementIssues({ ...centered, x: 290 }, viewport, true),
    ).toEqual(["not horizontally centered"]);
  });
  it("rejects clipping on each edge and invalid geometry", () => {
    expect(overlayPlacementIssues({ ...centered, x: -2 }, viewport)).toEqual([
      "left edge clipped",
    ]);
    expect(overlayPlacementIssues({ ...centered, y: -2 }, viewport)).toEqual([
      "top edge clipped",
    ]);
    expect(overlayPlacementIssues({ ...centered, x: 550 }, viewport)).toEqual([
      "right edge clipped",
    ]);
    expect(overlayPlacementIssues({ ...centered, y: 42 }, viewport)).toEqual([
      "bottom edge clipped",
    ]);
    expect(overlayPlacementIssues(null, viewport)).toEqual([
      "missing or invalid overlay",
    ]);
    expect(overlayPlacementIssues({ ...centered, width: 0 }, viewport)).toEqual(
      ["missing or invalid overlay"],
    );
  });
});

import { describe, expect, it } from "vitest";
import {
  resizeSteps,
  resizeViolations,
  type ResizeGeometry,
} from "../e2e/fixtures/renderer-resize.ts";

const good: ResizeGeometry = {
  viewport: { width: 1024, height: 768 },
  documentWidth: 1024,
  regions: [{ name: "list", x: 0, width: 1024 }],
  controls: [{ name: "Back", x: 8, y: 80, width: 100, height: 28 }],
};

describe("renderer resize geometry", () => {
  it("accepts contained regions and controls", () => {
    expect(resizeViolations(good)).toEqual([]);
  });
  it("rejects a fixed wide list in a compact renderer even if clipped by the document", () => {
    expect(
      resizeViolations({
        ...good,
        regions: [{ name: "list", x: 0, width: 1280 }],
      }),
    ).toEqual(["list: horizontal containment"]);
  });
  it("rejects document overflow, negative control origins and offscreen actions", () => {
    expect(
      resizeViolations({
        ...good,
        documentWidth: 1080,
        controls: [
          { name: "Back", x: -20, y: 80, width: 100, height: 28 },
          { name: "Save", x: 900, y: 760, width: 100, height: 28 },
        ],
      }),
    ).toEqual([
      "document horizontal overflow",
      "Back: control outside window",
      "Save: control outside window",
    ]);
  });
  it("includes the approved sizes, both directions across the compact boundary and a wider frame", () => {
    expect(resizeSteps.map(({ width }) => width)).toEqual([
      1280, 1200, 1025, 1024, 1024, 1025, 1440, 1280,
    ]);
    expect(resizeSteps).toContainEqual({ width: 1280, height: 800 });
    expect(resizeSteps).toContainEqual({ width: 1024, height: 768 });
  });
});

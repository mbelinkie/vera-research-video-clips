import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReviewBoxFields, ReviewRaster } from "./page-review-raster.tsx";
import type { OwnPageReview } from "./page-workspace-data.ts";
import type { ReviewDecisions } from "./page-review-decisions.ts";

const a = "10000000-0000-4000-8000-000000000000";
const b = "20000000-0000-4000-8000-000000000000";
const capture = {
  captureId: a,
  rasterDigest: "sha256:" + "a".repeat(64),
  width: 400,
  height: 600,
};
const own: OwnPageReview = {
  projectId: a,
  sourceId: a,
  pageId: a,
  reviewId: b,
  expectedSourceVersion: 1,
  review: {
    baseHead: { revision: 1, revisionHash: capture.rasterDigest },
    capture,
    regions: [
      { regionId: a, outcome: "missing" },
      { regionId: b, outcome: "missing" },
    ],
  },
};
const box = { x: 10, y: 20, width: 30, height: 40 };
const onDraw = () => {};

describe("mounted replacement raster affordances", () => {
  it("uses replacement extent and renders only explicit confirmed redraws and the separate draft", () => {
    const decisions: ReviewDecisions = new Map([
      [a, { regionId: a, decision: "redraw", box }],
      [b, { regionId: b, decision: "remove" }],
    ]);
    const render = (draft?: { regionId: string; box: typeof box }) =>
      renderToStaticMarkup(
        createElement(ReviewRaster, {
          own,
          url: "blob:replacement",
          decisions,
          draft,
          enabled: true,
          onDraw,
        }),
      );
    const confirmed = render();
    expect(confirmed).toContain('alt="Replacement page picture"');
    expect(confirmed).toContain('viewBox="0 0 400 600"');
    expect(confirmed).toContain('data-review-confirmed="' + a + '"');
    expect(confirmed).not.toContain(b);
    expect(confirmed).not.toContain("data-review-draft");
    const editing = render({ regionId: a, box: { ...box, x: 50 } });
    expect(editing).not.toContain("data-review-confirmed");
    expect(editing).toContain("data-review-draft");
    expect(editing).toContain('x="50"');
  });

  it("exposes all four native-pixel fields and disables them during a write", () => {
    const html = renderToStaticMarkup(
      createElement(ReviewBoxFields, {
        draft: { regionId: a, box },
        capture,
        enabled: false,
        onDraw,
      }),
    );
    expect(html).toContain('aria-label="Replacement box in native pixels"');
    expect(html.match(/type="number"/g)).toHaveLength(4);
    expect(html.match(/disabled=""/g)).toHaveLength(4);
    for (const label of ["X", "Y", "Width", "Height"])
      expect(html).toContain("<label>" + label);
  });
});

import { describe, expect, it } from "vitest";
import {
  confirmReviewDraft,
  reviewBox,
  reviewNativePoint,
  reviewDecisionState,
  setReviewDecision,
  type ReviewDecisions,
} from "./page-review-decisions.ts";
import type { OwnPageReview } from "./page-workspace-data.ts";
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
      { regionId: b, outcome: "missing" },
      { regionId: a, outcome: "missing" },
    ],
  },
};
const earlier = [{ id: a }, { id: b }];
describe("replacement redraw decisions", () => {
  it("converts from current picture bounds at fit or full scale, independent of pane scroll", () => {
    for (const scale of [0.5, 1, 0.75]) {
      const bounds = {
        left: 30,
        top: -100,
        width: 400 * scale,
        height: 600 * scale,
      };
      expect(
        reviewNativePoint(
          { x: 30 + 100 * scale, y: -100 + 200 * scale },
          bounds,
          capture,
        ),
      ).toEqual({ x: 100, y: 200 });
      expect(
        reviewNativePoint({ x: 29, y: 0 }, bounds, capture),
      ).toBeUndefined();
    }
    expect(
      reviewNativePoint(
        { x: 0, y: 0 },
        { left: 0, top: 0, width: 0, height: 1 },
        capture,
      ),
    ).toBeUndefined();
  });
  it("rounds outward in either direction and refuses zero-area or out-of-bounds draws", () => {
    expect(
      reviewBox({ x: 30.5, y: 45.1 }, { x: 10.2, y: 20.4 }, capture),
    ).toEqual({ x: 10, y: 20, width: 21, height: 26 });
    expect(reviewBox({ x: 0, y: 0 }, { x: 400, y: 600 }, capture)).toEqual({
      x: 0,
      y: 0,
      width: 400,
      height: 600,
    });
    for (const end of [
      { x: 0, y: 1 },
      { x: 401, y: 1 },
      { x: 1, y: 601 },
      { x: NaN, y: 1 },
      { x: 1, y: Infinity },
    ])
      expect(reviewBox({ x: 0, y: 0 }, end, capture)).toBeUndefined();
  });
  it("counts only confirmed geometry and allows changing a decision without changing earlier order", () => {
    const empty: ReviewDecisions = new Map();
    const draft = { regionId: a, box: { x: 10, y: 20, width: 30, height: 40 } };
    expect(reviewDecisionState(own, earlier, empty).progress.completed).toBe(0);
    expect(confirmReviewDraft(own, empty, { regionId: a })).toBe(empty);
    expect(
      confirmReviewDraft(own, empty, {
        ...draft,
        box: { ...draft.box, width: 500 },
      }),
    ).toBe(empty);
    const confirmed = confirmReviewDraft(own, empty, draft);
    expect(empty.size).toBe(0);
    expect(reviewDecisionState(own, earlier, confirmed, a)).toMatchObject({
      progress: { completed: 1 },
      nextRegionId: b,
      complete: false,
    });
    const all = setReviewDecision(own, confirmed, {
      regionId: b,
      decision: "remove",
    });
    expect(reviewDecisionState(own, earlier, all)).toMatchObject({
      complete: true,
      decisions: [
        { regionId: a, decision: "redraw", box: draft.box },
        { regionId: b, decision: "remove" },
      ],
    });
    const changed = setReviewDecision(own, all, {
      regionId: a,
      decision: "remove",
    });
    expect(reviewDecisionState(own, earlier, changed).decisions[0]).toEqual({
      regionId: a,
      decision: "remove",
    });
    expect(
      setReviewDecision(own, all, { regionId: "foreign", decision: "remove" }),
    ).toBe(all);
    expect(
      reviewDecisionState(
        own,
        earlier,
        new Map([
          ...all,
          ["foreign", { regionId: "foreign", decision: "remove" }],
        ]),
      ).complete,
    ).toBe(false);
    expect(
      reviewDecisionState(
        { ...own, review: { ...own.review, regions: [] } },
        [],
        empty,
      ).complete,
    ).toBe(true);
  });
});

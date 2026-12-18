import {
  completeReviewDecisions,
  validReviewDecision,
  type OwnPageReview,
  type ReviewDecision,
} from "./page-workspace-data.ts";
import { derivePageReviewProgress } from "./page-review-progress.ts";
import { nextUnresolvedRegionId } from "./page-review-navigation.ts";

type Point = { x: number; y: number };
type Extent = { width: number; height: number };
export type ReviewBox = Extract<ReviewDecision, { decision: "redraw" }>["box"];
export type ReviewDraft = { regionId: string; box?: ReviewBox };
export type ReviewDecisions = ReadonlyMap<string, ReviewDecision>;

// Convert against the actual rendered raster bounds, not pane size or old geometry.
export function reviewNativePoint(
  point: Point,
  bounds: Extent & { left: number; top: number },
  capture: Extent,
): Point | undefined {
  if (
    ![
      point.x,
      point.y,
      bounds.left,
      bounds.top,
      bounds.width,
      bounds.height,
    ].every(Number.isFinite) ||
    bounds.width <= 0 ||
    bounds.height <= 0 ||
    !validExtent(capture)
  )
    return undefined;
  const x = (point.x - bounds.left) / bounds.width;
  const y = (point.y - bounds.top) / bounds.height;
  if (x < 0 || x > 1 || y < 0 || y > 1) return undefined;
  return { x: x * capture.width, y: y * capture.height };
}

function validExtent(capture: Extent) {
  return (
    Number.isSafeInteger(capture.width) &&
    Number.isSafeInteger(capture.height) &&
    capture.width > 0 &&
    capture.height > 0
  );
}

export function reviewBox(
  a: Point,
  b: Point,
  capture: Extent,
): ReviewBox | undefined {
  if (
    !validExtent(capture) ||
    [a, b].some(
      (p) =>
        !Number.isFinite(p.x) ||
        !Number.isFinite(p.y) ||
        p.x < 0 ||
        p.y < 0 ||
        p.x > capture.width ||
        p.y > capture.height,
    ) ||
    a.x === b.x ||
    a.y === b.y
  )
    return undefined;
  const x = Math.floor(Math.min(a.x, b.x));
  const y = Math.floor(Math.min(a.y, b.y));
  return {
    x,
    y,
    width: Math.ceil(Math.max(a.x, b.x)) - x,
    height: Math.ceil(Math.max(a.y, b.y)) - y,
  };
}

export function setReviewDecision(
  own: OwnPageReview,
  decisions: ReviewDecisions,
  decision: ReviewDecision,
): ReviewDecisions {
  if (!validReviewDecision(own, decision)) return decisions;
  return new Map(decisions).set(decision.regionId, structuredClone(decision));
}

export function confirmReviewDraft(
  own: OwnPageReview,
  decisions: ReviewDecisions,
  draft: ReviewDraft,
): ReviewDecisions {
  return draft.box
    ? setReviewDecision(own, decisions, {
        regionId: draft.regionId,
        decision: "redraw",
        box: draft.box,
      })
    : decisions;
}

export function reviewDecisionState(
  own: OwnPageReview,
  earlier: readonly { id: string }[],
  decisions: ReviewDecisions,
  current?: string,
) {
  const confirmed = new Map(
    [...decisions]
      .filter(([id, d]) => id === d.regionId && validReviewDecision(own, d))
      .map(([id, d]) => [id, d.decision] as const),
  );
  const progress = derivePageReviewProgress(earlier, confirmed);
  const ordered = earlier.flatMap((r) =>
    confirmed.has(r.id) ? [decisions.get(r.id)!] : [],
  );
  return {
    progress,
    nextRegionId: nextUnresolvedRegionId(
      earlier.map((r) => r.id),
      current,
      progress.unresolvedRegionIds,
    ),
    complete:
      progress.allDecided &&
      ordered.length === decisions.size &&
      completeReviewDecisions(own, ordered),
    decisions: ordered,
  };
}

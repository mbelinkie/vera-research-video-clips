import type { DisplayPageRevision } from "./page-workspace-data.ts";

type EarlierRegion = Pick<
  DisplayPageRevision["groups"][number]["regions"][number],
  "id"
>;
type RegionId = EarlierRegion["id"];

// Confirmed choices only, not wire payloads, proposals or redraw drafts.
export type PageReviewDecision = "accept" | "remove" | "redraw";

export interface PageReviewProgress {
  total: number;
  completed: number;
  unresolvedRegionIds: RegionId[];
  rows: { regionId: RegionId; decision: PageReviewDecision | null }[];
  allDecided: boolean;
}

/**
 * Preserve the supplied earlier-region order (IDs are unique at the Page data
 * boundary). The caller scopes decisions to the active review. Unknown IDs
 * do not affect presentation. Completeness alone does not authorize a revision:
 * the server independently validates scope, evidence and revision eligibility.
 */
export function derivePageReviewProgress(
  earlier: readonly EarlierRegion[],
  decisions: ReadonlyMap<RegionId, PageReviewDecision>,
): PageReviewProgress {
  const rows: PageReviewProgress["rows"] = [];
  const unresolvedRegionIds: RegionId[] = [];
  for (const region of earlier) {
    const choice = decisions.get(region.id);
    const decision =
      choice === "accept" || choice === "remove" || choice === "redraw"
        ? choice
        : null;
    rows.push({ regionId: region.id, decision });
    if (decision === null) unresolvedRegionIds.push(region.id);
  }
  return {
    total: rows.length,
    completed: rows.length - unresolvedRegionIds.length,
    unresolvedRegionIds,
    rows,
    allDecided: unresolvedRegionIds.length === 0,
  };
}

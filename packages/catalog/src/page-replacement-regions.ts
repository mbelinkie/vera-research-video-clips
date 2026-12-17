import {
  commitRefresh,
  type PageHistory,
  type PageSaveFailure,
  type PageSaveResult,
  type RefreshCommit,
  type RefreshDecision,
  type RefreshReview,
  type RegionOutcome,
  type TrustedRefreshEvidence,
} from "@research-video/contracts/page-revision";

type Found = Extract<RegionOutcome, { outcome: "carried_over" | "remapped" }>;
type PendingFound = Omit<Found, "confirmation"> & {
  confirmation?: Found["confirmation"];
};
type PendingOutcome = PendingFound | Exclude<RegionOutcome, Found>;
type Redraw = Extract<RefreshDecision, { decision: "redraw" }>;
type PendingDecision =
  | Exclude<RefreshDecision, Redraw>
  | (Omit<Redraw, "box"> & { box?: Redraw["box"] });

export type ReplacementReview = Omit<RefreshReview, "regions"> & {
  regions: readonly PendingOutcome[];
};
export type ReplacementCommit = Omit<RefreshCommit, "decisions"> & {
  decisions: readonly PendingDecision[];
};

export type ReplacementGap = {
  regionId: string;
  reason:
    | "missing_decision"
    | "missing_position"
    | "missing_outcome"
    | "missing_review_evidence";
};

export type ReplacementAssembly =
  | { status: "complete"; candidate: Extract<PageSaveResult, { ok: true }> }
  | { status: "incomplete"; unresolved: ReplacementGap[] }
  | { status: "refused"; reason: PageSaveFailure };

const found = (o: PendingOutcome): o is PendingFound =>
  o.outcome === "carried_over" || o.outcome === "remapped";

function hasPosition(o: PendingFound): o is Found {
  const geometry = o.confirmation?.geometry;
  // Absence is incomplete; canonical commit validates all supplied geometry.
  return geometry != null && (!Array.isArray(geometry) || geometry.length > 0);
}

/**
 * Pure assembly of a candidate replacement from an already scoped review.
 * Not a wire parser, evidence provider, permission check or storage operation.
 * Complete inputs always go through the upstream canonical assembler.
 */
export function assembleReplacementRegions(
  history: PageHistory,
  review: ReplacementReview,
  commit: ReplacementCommit,
  savedAt: string,
  evidence?: TrustedRefreshEvidence,
): ReplacementAssembly {
  if (commit.action === "cancel")
    return { status: "refused", reason: "cancelled" };
  if (commit.action !== "save")
    return { status: "refused", reason: "invalid_decision" };

  // Caller supplies validated saved history, as at the existing catalog seam.
  const base = history.revisions.at(-1)!;
  const earlier = base.groups.flatMap((g) => g.regions);
  const ids = new Set(earlier.map((r) => r.id));
  const outcomes = new Map<string, PendingOutcome>();
  for (const o of review.regions) {
    if (
      !ids.has(o.regionId) ||
      outcomes.has(o.regionId) ||
      (!found(o) && o.outcome !== "missing" && o.outcome !== "ambiguous")
    )
      return { status: "refused", reason: "invalid_review" };
    outcomes.set(o.regionId, o);
  }
  const decisions = new Map<string, PendingDecision>();
  for (const d of commit.decisions) {
    if (!ids.has(d.regionId) || decisions.has(d.regionId))
      return { status: "refused", reason: "invalid_decision" };
    if (
      d.decision !== "accept" &&
      d.decision !== "remove" &&
      d.decision !== "redraw"
    )
      return { status: "refused", reason: "invalid_decision" };
    decisions.set(d.regionId, d);
  }

  const unresolved: ReplacementGap[] = [];
  for (const { id } of earlier) {
    const d = decisions.get(id);
    const o = outcomes.get(id);
    let reason: ReplacementGap["reason"] | undefined;
    if (!d) reason = "missing_decision";
    else if (d.decision === "redraw" && d.box == null)
      reason = "missing_position";
    else if (d.decision === "accept" && (!o || !found(o) || !hasPosition(o)))
      reason = "missing_position";
    else if (!o) reason = "missing_outcome";
    else if (found(o) && !hasPosition(o)) reason = "missing_review_evidence";
    if (reason) unresolved.push({ regionId: id, reason });
  }
  if (unresolved.length > 0) return { status: "incomplete", unresolved };

  // Preserve exact reviewed ordering and values. Narrow types without a
  // non-null assertion or unsafe cast of partially reviewed payloads.
  const completeOutcomes: RegionOutcome[] = [];
  for (const o of review.regions) {
    if (found(o)) {
      if (!hasPosition(o))
        return {
          status: "incomplete",
          unresolved: [
            { regionId: o.regionId, reason: "missing_review_evidence" },
          ],
        };
      completeOutcomes.push(o);
    } else completeOutcomes.push(o);
  }
  const completeDecisions: RefreshDecision[] = [];
  for (const d of commit.decisions) {
    if (d.decision === "redraw") {
      if (d.box == null)
        return {
          status: "incomplete",
          unresolved: [{ regionId: d.regionId, reason: "missing_position" }],
        };
      completeDecisions.push({ ...d, box: d.box });
    } else completeDecisions.push(d);
  }

  const candidate = commitRefresh(
    history,
    { ...review, regions: completeOutcomes },
    { ...commit, decisions: completeDecisions },
    savedAt,
    evidence,
  );
  return candidate.ok
    ? { status: "complete", candidate }
    : { status: "refused", reason: candidate.reason };
}

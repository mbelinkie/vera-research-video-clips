import { isDeepStrictEqual } from "node:util";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  pageLinesFromSpotlightConfirmation,
  type PageRevision,
  type PageCaptureRef,
  type RefreshReview,
  type RegionOutcome,
  type SpotlightConfirmation,
  type TrustedRefreshEvidence,
} from "@research-video/contracts/page-revision";
import { CatalogConflictError } from "./catalog-errors.ts";

export type EvidenceScope = {
  projectId: string;
  sourceId: string;
  pageId: string;
  baseHead: RefreshReview["baseHead"];
  capture: PageCaptureRef;
};
type Found = Extract<RegionOutcome, { outcome: "carried_over" | "remapped" }>;
// Only a server-side adapter backed by authoritative immutable records may
// implement this interface. The transaction handle is not a browser capability.
export type RegionEvidence = {
  scope: EvidenceScope;
  regionId: string;
  // Association IDs come from the region binding, not the returned records.
  oldConfirmationId: string;
  destinationConfirmationId: string;
  oldConfirmation: SpotlightConfirmation;
  destination: Found;
  proposals: TrustedRefreshEvidence["proposals"];
  decisions: TrustedRefreshEvidence["decisions"];
};
export interface PageEvidenceProvider {
  load(
    tx: Pick<SqlDatabase, "query">,
    scope: EvidenceScope,
    regionId: string,
  ): Promise<RegionEvidence | undefined>;
}

export async function loadReviewedEvidence(
  tx: Pick<SqlDatabase, "query">,
  projectId: string,
  base: PageRevision,
  capture: PageCaptureRef,
  provider?: PageEvidenceProvider,
): Promise<{ review: RefreshReview; evidence: TrustedRefreshEvidence }> {
  const baseHead = { revision: base.revision, revisionHash: base.revisionHash };
  const scope: EvidenceScope = {
    projectId,
    sourceId: base.sourceId,
    pageId: base.pageId,
    baseHead,
    capture,
  };
  const review: RefreshReview = { baseHead, capture, regions: [] };
  const oldConfirmationByRegion: Record<string, string> = {};
  const confirmations: SpotlightConfirmation[] = [];
  const proposals: TrustedRefreshEvidence["proposals"][number][] = [];
  const decisions: TrustedRefreshEvidence["decisions"][number][] = [];
  const used = new Set<string>();
  const oldUsed = new Set<string>();
  for (const region of base.groups.flatMap((g) => g.regions)) {
    const bound =
      region.kind === "text"
        ? await provider?.load(tx, scope, region.id)
        : undefined;
    if (!bound) {
      review.regions.push({ regionId: region.id, outcome: "missing" });
      continue;
    }
    const old = pageLinesFromSpotlightConfirmation(
      bound.oldConfirmation,
      base.capture,
    );
    const dest = pageLinesFromSpotlightConfirmation(
      bound.destination.confirmation,
      capture,
    );
    if (
      !isDeepStrictEqual(bound.scope, scope) ||
      bound.regionId !== region.id ||
      bound.destination.regionId !== region.id ||
      !old ||
      !dest ||
      old.evidenceId !== bound.oldConfirmationId ||
      dest.evidenceId !== bound.destinationConfirmationId ||
      oldUsed.has(old.evidenceId) ||
      !isDeepStrictEqual(old.lineBoxes, region.lineBoxes) ||
      (region.remap && old.evidenceId !== region.remap.evidenceId) ||
      used.has(dest.evidenceId) ||
      (bound.destination.outcome === "carried_over" &&
        bound.destination.confirmation.remapDecisionId !== null)
    ) {
      throw new CatalogConflictError(
        "Region evidence does not match this Page review.",
      );
    }
    used.add(dest.evidenceId);
    oldUsed.add(old.evidenceId);
    oldConfirmationByRegion[region.id] = old.evidenceId;
    confirmations.push(bound.destination.confirmation);
    proposals.push(...bound.proposals);
    decisions.push(...bound.decisions);
    review.regions.push(bound.destination);
  }
  return {
    review,
    evidence: {
      pageId: base.pageId,
      baseHead,
      oldConfirmationByRegion,
      confirmations,
      proposals,
      decisions,
    },
  };
}

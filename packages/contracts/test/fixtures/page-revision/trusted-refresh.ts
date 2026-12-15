// Generated test-only trust source. The proposed API separates server-held evidence from the review payload.
import { readFileSync } from "node:fs";
import { commitRefresh, pageHead, type PageHistory, type RefreshCommit, type RefreshReview, type SpotlightConfirmation } from "../../../src/page-revision.js";

export interface TrustedRefreshEvidence {
  pageId: string;
  baseHead: ReturnType<typeof pageHead>;
  oldConfirmationByRegion: Record<string, string>;
  confirmations: SpotlightConfirmation[];
  proposals: { recordType: "remap_proposal"; recordId: string; oldConfirmationId: string; newRaster: { captureRevisionId: string; rasterDigest: string; width: number; height: number } }[];
  decisions: { recordType: "remap_decision"; recordId: string; remapProposalId: string; decision: "accept_remap" | "keep_old" | "redraw"; newConfirmationId: string | null }[];
}

const id = (suffix: string) => `00000000-0000-4000-8000-00000000${suffix}`;

// Fixed correspondence, never derived from a possibly substituted review confirmation.
// Old identities are synthetic because the v1 saved Page did not store initial confirmation ids.
export function trustedEvidence(history: PageHistory, capture: RefreshReview["capture"]): TrustedRefreshEvidence {
  const pairs = [
    { region: "0200", old: "4101", proposal: "4109", decision: "4110", next: "4112" },
    { region: "0202", old: "4102", proposal: "4113", decision: "4114", next: "4116" },
  ];
  // Read the independently generated service records, not the refresh review envelope.
  const records = JSON.parse(readFileSync(new URL("./spotlight-confirmations.json", import.meta.url), "utf8")) as
    { revenue: SpotlightConfirmation; qualification: SpotlightConfirmation };
  return {
    confirmations: [records.revenue, records.qualification],
    pageId: history.revisions[0]!.pageId,
    baseHead: pageHead(history),
    oldConfirmationByRegion: Object.fromEntries(pairs.map((pair) => [id(pair.region), id(pair.old)])),
    proposals: pairs.map((pair) => ({ recordType: "remap_proposal", recordId: id(pair.proposal),
      oldConfirmationId: id(pair.old), newRaster: { captureRevisionId: capture.captureId,
        rasterDigest: capture.rasterDigest, width: capture.width, height: capture.height } })),
    decisions: pairs.map((pair) => ({ recordType: "remap_decision", recordId: id(pair.decision),
      remapProposalId: id(pair.proposal), decision: "accept_remap", newConfirmationId: id(pair.next) })),
  };
}

// The fifth argument models the independently loaded Research evidence source.
// An absent trust source must not authorize a found region.
export const commitWithEvidence: (history: PageHistory, review: RefreshReview, commit: RefreshCommit,
  savedAt: string, evidence: TrustedRefreshEvidence) => ReturnType<typeof commitRefresh> = commitRefresh;

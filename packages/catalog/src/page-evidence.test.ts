import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import {
  readPageHistory,
  commitRefresh,
  refreshConfirmationDigest,
  type SpotlightConfirmation,
  type RefreshDecision,
  type RefreshReview,
  type RegionOutcome,
} from "@research-video/contracts/page-revision";
import type { SqlDatabase } from "@research-video/db-cloud";
import {
  loadReviewedEvidence,
  type PageEvidenceProvider,
  type RegionEvidence,
} from "./page-evidence.ts";

const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../contracts/test/fixtures/page-revision/normal-refresh.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { history: unknown; review: RefreshReview };
const history = readPageHistory(fixture.history),
  base = history.revisions.at(-1)!;
const projectId = "11111111-1111-4111-8111-111111111111";
const tx = {
  query: async () => {
    throw Error("No DB for fixture");
  },
} as Pick<SqlDatabase, "query">;
function canonical(v: unknown): string {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v !== null && typeof v === "object")
    return (
      "{" +
      Object.entries(v)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, c]) => JSON.stringify(k) + ":" + canonical(c))
        .join(",") +
      "}"
    );
  return JSON.stringify(v);
}
it("refuses two valid same-raster confirmations swapped against independently bound region IDs", async () => {
  const { capture, baseHead } = fixture.review;
  const scope = {
    projectId,
    pageId: base.pageId,
    sourceId: base.sourceId,
    baseHead,
    capture,
  };
  const found = fixture.review.regions.filter(
    (
      r,
    ): r is Extract<RegionOutcome, { outcome: "remapped" | "carried_over" }> =>
      r.outcome === "remapped" || r.outcome === "carried_over",
  );
  const regions = base.groups
    .flatMap((g) => g.regions)
    .filter((r) => r.kind === "text");
  const bindings = regions.map((region, i): RegionEvidence => {
    const destination = found[i]!;
    const geometry = region.lineBoxes!.map((r, j) => ({
      ...r,
      id: "old-line-" + j,
      granularity: "line" as const,
    }));
    // Synthetic old confirmation; new geometry and records use the pinned upstream fixture.
    const oldConfirmation: SpotlightConfirmation = {
      recordId: "00000000-0000-4000-8000-00000000410" + (i + 1),
      recordType: "author_confirmation",
      source: "ocr_proposal",
      raster: {
        captureRevisionId: base.capture.captureId,
        rasterDigest: base.capture.rasterDigest,
        width: base.capture.width,
        height: base.capture.height,
      },
      geometry,
      geometryDigest:
        "sha256:" +
        createHash("sha256")
          .update(canonical(geometry) + "\n")
          .digest("hex"),
      remapDecisionId: null,
    };
    return {
      scope,
      regionId: region.id,
      oldConfirmation,
      oldConfirmationId: oldConfirmation.recordId,
      destinationConfirmationId: destination.confirmation.recordId,
      destination: {
        ...destination,
        outcome: "carried_over",
        confirmation: { ...destination.confirmation, remapDecisionId: null },
      },
      proposals: [],
      decisions: [],
    };
  });
  const provider: PageEvidenceProvider = {
    load: async (_tx, _scope, regionId) =>
      bindings.find((b) => b.regionId === regionId),
  };
  const { review, evidence } = await loadReviewedEvidence(
    tx,
    projectId,
    base,
    capture,
    provider,
  );
  const decisions: RefreshDecision[] = review.regions.map((r) => ({
    regionId: r.regionId,
    decision: r.outcome === "carried_over" ? "accept" : "remove",
  }));
  const result = commitRefresh(
    history,
    review,
    {
      action: "save",
      expected: baseHead,
      capture,
      decisions,
      confirmationDigest: refreshConfirmationDigest(review, decisions),
    },
    "2026-12-09T12:00:00.000Z",
    evidence,
  );
  expect(result.ok).toBe(true);
  const first = bindings[0]!,
    second = bindings[1]!;
  const swap: PageEvidenceProvider = {
    load: async (_tx, _scope, id) =>
      id === first.regionId
        ? {
            ...first,
            destination: {
              ...first.destination,
              confirmation: second.destination.confirmation,
            },
          }
        : id === second.regionId
          ? {
              ...second,
              destination: {
                ...second.destination,
                confirmation: first.destination.confirmation,
              },
            }
          : undefined,
  };
  await expect(
    loadReviewedEvidence(tx, projectId, base, capture, swap),
  ).rejects.toThrow("Region evidence");
  const wrongOld: PageEvidenceProvider = {
    load: async (_tx, _scope, id) =>
      id === first.regionId
        ? { ...first, oldConfirmationId: second.oldConfirmationId }
        : bindings.find((b) => b.regionId === id),
  };
  await expect(
    loadReviewedEvidence(tx, projectId, base, capture, wrongOld),
  ).rejects.toThrow("Region evidence");
  const wrongScope: PageEvidenceProvider = {
    load: async (_tx, _scope, id) =>
      id === first.regionId
        ? { ...first, scope: { ...scope, projectId: "other-project" } }
        : bindings.find((b) => b.regionId === id),
  };
  await expect(
    loadReviewedEvidence(tx, projectId, base, capture, wrongScope),
  ).rejects.toThrow("Region evidence");
  expect(
    (
      await loadReviewedEvidence(tx, projectId, base, capture)
    ).review.regions.every((r) => r.outcome === "missing"),
  ).toBe(true);
});

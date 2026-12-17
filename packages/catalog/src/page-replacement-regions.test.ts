import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  applyPageEdit,
  commitRefresh,
  createPage,
  oneBoxFromLines,
  pageHead,
  readPageHistory,
  refreshConfirmationDigest,
  type RefreshCommit,
  type RefreshDecision,
  type RefreshReview,
} from "@research-video/contracts/page-revision";
import { trustedEvidence } from "../../contracts/test/fixtures/page-revision/trusted-refresh.ts";
import {
  assembleReplacementRegions,
  type ReplacementCommit,
  type ReplacementReview,
} from "./page-replacement-regions.ts";

const time = "2026-12-09T10:00:00.000Z";
const fixture = JSON.parse(
  readFileSync(
    new URL(
      "../../contracts/test/fixtures/page-revision/normal-refresh.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { history: unknown; review: RefreshReview; commit: RefreshCommit };

const history = readPageHistory(fixture.history);
const base = history.revisions.at(-1)!;
const [revenue, box, qualification, comment] = base.groups.flatMap(
  (g) => g.regions,
);
const trust = () => trustedEvidence(history, fixture.review.capture);
function withDecisions(decisions: RefreshDecision[]): RefreshCommit {
  return {
    ...fixture.commit,
    decisions,
    // Tests simulate a fresh explicit approval. Never do this implicitly in production.
    confirmationDigest: refreshConfirmationDigest(fixture.review, decisions),
  };
}

describe("assemble reviewed Page replacement regions", () => {
  it("preserves ordered groups and stable region metadata using only the new positions", () => {
    const review = structuredClone(fixture.review);
    const commit = withDecisions([...fixture.commit.decisions].reverse());
    const before = structuredClone({ history, review, commit });
    const evidence = trust();
    const oracle = commitRefresh(history, review, commit, time, evidence);
    const result = assembleReplacementRegions(
      history,
      review,
      commit,
      time,
      evidence,
    );
    expect(result.status).toBe("complete");
    if (result.status !== "complete") throw Error(result.status);
    expect(result.candidate).toEqual(oracle);
    const groups = result.candidate.revision.groups;
    expect(groups.map((g) => [g.id, g.name])).toEqual(
      base.groups.map((g) => [g.id, g.name]),
    );
    expect(groups.map((g) => g.regions.map((r) => r.id))).toEqual([
      [revenue!.id, box!.id],
      [qualification!.id],
      [],
    ]);
    expect(groups[0]!.regions[0]).toEqual({
      id: revenue!.id,
      kind: "text",
      shape: revenue!.shape,
      lineBoxes: [
        { x: 100, y: 190, width: 600, height: 30 },
        { x: 100, y: 222, width: 420, height: 30 },
      ],
      box: { x: 90, y: 180, width: 620, height: 82 },
      wordRange: { start: 40, end: 59 },
      remap: {
        fromRevision: base.revision,
        fromRegionId: revenue!.id,
        outcome: "remapped",
        evidenceId: "00000000-0000-4000-8000-000000004112",
      },
    });
    expect(groups[0]!.regions[1]).toEqual({
      id: box!.id,
      kind: "box",
      shape: "box",
      box: { x: 820, y: 210, width: 300, height: 200 },
    });
    expect(groups[1]!.regions[0]).not.toHaveProperty("wordRange");
    expect(groups[1]!.regions[0]!.remap?.evidenceId).toBe(
      "00000000-0000-4000-8000-000000004116",
    );
    expect(result.candidate.revision.removals).toEqual([
      {
        groupId: base.groups[2]!.id,
        regionId: comment!.id,
        reason: "missing_on_capture",
      },
    ]);
    expect(result.candidate.revision.capture).toEqual(review.capture);
    expect(result.candidate.revision.parentHash).toBe(base.revisionHash);
    expect(
      Object.isFrozen(result.candidate.revision.groups[0]!.regions[0]!.box),
    ).toBe(true);
    expect({ history, review, commit }).toEqual(before);
    expect(result.candidate.revision.groups[0]!.regions[0]!.box).not.toBe(
      revenue!.box,
    );
    expect(readPageHistory(result.candidate.history)).toEqual(
      result.candidate.history,
    );
  });

  it("keeps groups and explicit removal records even when all regions are dropped", () => {
    const decisions: RefreshDecision[] = base.groups.flatMap((g) =>
      g.regions.map((r) => ({ regionId: r.id, decision: "remove" as const })),
    );
    const result = assembleReplacementRegions(
      history,
      fixture.review,
      withDecisions(decisions),
      time,
      trust(),
    );
    if (result.status !== "complete") throw Error(result.status);
    expect(result.candidate.revision.groups).toEqual(
      base.groups.map((g) => ({
        id: g.id,
        name: g.name,
        regions: [],
      })),
    );
    expect(result.candidate.revision.removals).toEqual([
      { groupId: base.groups[0]!.id, regionId: revenue!.id, reason: "author" },
      {
        groupId: base.groups[0]!.id,
        regionId: box!.id,
        reason: "missing_on_capture",
      },
      {
        groupId: base.groups[1]!.id,
        regionId: qualification!.id,
        reason: "author",
      },
      {
        groupId: base.groups[2]!.id,
        regionId: comment!.id,
        reason: "missing_on_capture",
      },
    ]);
  });

  it("reports missing decision and both kinds of missing kept position in base order, with no candidate", () => {
    const review: ReplacementReview = {
      ...fixture.review,
      regions: fixture.review.regions.map((o) =>
        o.regionId === revenue!.id
          ? { regionId: o.regionId, outcome: "remapped" as const }
          : o,
      ),
    };
    const commit: ReplacementCommit = {
      ...fixture.commit,
      decisions: [
        { regionId: comment!.id, decision: "remove" },
        { regionId: box!.id, decision: "redraw" },
        { regionId: revenue!.id, decision: "accept" },
      ],
    };
    expect(
      assembleReplacementRegions(history, review, commit, time, trust()),
    ).toEqual({
      status: "incomplete",
      unresolved: [
        { regionId: revenue!.id, reason: "missing_position" },
        { regionId: box!.id, reason: "missing_position" },
        { regionId: qualification!.id, reason: "missing_decision" },
      ],
    });
  });

  it("does not treat an explicit accept of an unresolved proposal as a position", () => {
    const commit: ReplacementCommit = {
      ...fixture.commit,
      decisions: fixture.commit.decisions.map((d) =>
        d.regionId === box!.id
          ? { regionId: d.regionId, decision: "accept" as const }
          : d,
      ),
    };
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        commit,
        time,
        trust(),
      ),
    ).toEqual({
      status: "incomplete",
      unresolved: [{ regionId: box!.id, reason: "missing_position" }],
    });
  });

  it("refuses duplicate or foreign decision IDs, never last-wins", () => {
    const foreign = "00000000-0000-4000-8000-000000000099";
    for (const extra of [
      fixture.commit.decisions[0]!,
      { regionId: foreign, decision: "remove" as const },
    ]) {
      const commit = withDecisions([...fixture.commit.decisions, extra]);
      expect(
        assembleReplacementRegions(
          history,
          fixture.review,
          commit,
          time,
          trust(),
        ),
      ).toEqual({
        status: "refused",
        reason: "invalid_decision",
      });
    }
  });

  it("does not make a complete candidate from review geometry without independent evidence", () => {
    expect(
      assembleReplacementRegions(history, fixture.review, fixture.commit, time),
    ).toEqual({
      status: "refused",
      reason: "invalid_review",
    });
    const evidence = trust();
    const wrong = {
      ...evidence,
      oldConfirmationByRegion: {
        ...evidence.oldConfirmationByRegion,
        [revenue!.id]: box!.id,
      },
    };
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        fixture.commit,
        time,
        wrong,
      ),
    ).toEqual({
      status: "refused",
      reason: "invalid_review",
    });
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        {
          ...fixture.commit,
          confirmationDigest: "sha256:" + "f".repeat(64),
        },
        time,
        evidence,
      ),
    ).toEqual({ status: "refused", reason: "review_changed" });
  });

  it("handles zero earlier regions as a complete, explicitly empty review", () => {
    const empty = createPage({
      pageId: base.pageId,
      sourceId: base.sourceId,
      capture: base.capture,
      savedAt: time,
    });
    const review: RefreshReview = {
      baseHead: pageHead(empty),
      capture: fixture.review.capture,
      regions: [],
    };
    const commit: RefreshCommit = {
      action: "save",
      expected: review.baseHead,
      capture: review.capture,
      decisions: [],
      confirmationDigest: refreshConfirmationDigest(review, []),
    };
    const result = assembleReplacementRegions(empty, review, commit, time);
    if (result.status !== "complete") throw Error(result.status);
    expect(result.candidate.revision.groups).toEqual([]);
    expect(result.candidate.revision.removals).toEqual([]);
    expect(empty.revisions).toHaveLength(1);
  });
});

describe("replacement assembly boundary", () => {
  it("refuses invalid IDs and choices even when another decision is missing", () => {
    const partial = fixture.commit.decisions.filter(
      (d) => d.regionId !== qualification!.id,
    );
    const foreign = "00000000-0000-4000-8000-000000000099";
    for (const extra of [
      partial[0]!,
      { regionId: foreign, decision: "remove" as const },
    ]) {
      expect(
        assembleReplacementRegions(
          history,
          fixture.review,
          { ...fixture.commit, decisions: [...partial, extra] },
          time,
          trust(),
        ),
      ).toEqual({ status: "refused", reason: "invalid_decision" });
    }
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        {
          ...fixture.commit,
          decisions: partial.map((d) =>
            d.regionId === revenue!.id
              ? { regionId: d.regionId, decision: "keep_old" as never }
              : d,
          ),
        },
        time,
        trust(),
      ),
    ).toEqual({ status: "refused", reason: "invalid_decision" });
    for (const extra of [
      fixture.review.regions[0]!,
      { regionId: foreign, outcome: "missing" as const },
    ]) {
      expect(
        assembleReplacementRegions(
          history,
          { ...fixture.review, regions: [...fixture.review.regions, extra] },
          { ...fixture.commit, decisions: partial },
          time,
          trust(),
        ),
      ).toEqual({ status: "refused", reason: "invalid_review" });
    }
    expect(
      assembleReplacementRegions(
        history,
        {
          ...fixture.review,
          regions: fixture.review.regions.map((o) =>
            o.regionId === revenue!.id
              ? { ...o, outcome: "proposed" as never }
              : o,
          ),
        },
        { ...fixture.commit, decisions: partial },
        time,
        trust(),
      ),
    ).toEqual({ status: "refused", reason: "invalid_review" });
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        { ...fixture.commit, action: "keep_old" as never, decisions: partial },
        time,
        trust(),
      ),
    ).toEqual({ status: "refused", reason: "invalid_decision" });
  });

  it("reports a single missing decision even for a confirmed proposal", () => {
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        {
          ...fixture.commit,
          decisions: fixture.commit.decisions.filter(
            (d) => d.regionId !== revenue!.id,
          ),
        },
        time,
        trust(),
      ),
    ).toEqual({
      status: "incomplete",
      unresolved: [{ regionId: revenue!.id, reason: "missing_decision" }],
    });
  });

  it("distinguishes missing outcomes and missing review evidence for explicit drops", () => {
    const decisions = fixture.commit.decisions.map((d) =>
      d.regionId === revenue!.id
        ? { regionId: d.regionId, decision: "remove" as const }
        : d,
    );
    const commit = withDecisions(decisions);
    expect(
      assembleReplacementRegions(
        history,
        {
          ...fixture.review,
          regions: fixture.review.regions.filter(
            (o) => o.regionId !== revenue!.id,
          ),
        },
        commit,
        time,
        trust(),
      ),
    ).toEqual({
      status: "incomplete",
      unresolved: [{ regionId: revenue!.id, reason: "missing_outcome" }],
    });
    expect(
      assembleReplacementRegions(
        history,
        {
          ...fixture.review,
          regions: fixture.review.regions.map((o) =>
            o.regionId === revenue!.id
              ? { regionId: o.regionId, outcome: "remapped" as const }
              : o,
          ),
        },
        commit,
        time,
        trust(),
      ),
    ).toEqual({
      status: "incomplete",
      unresolved: [
        { regionId: revenue!.id, reason: "missing_review_evidence" },
      ],
    });
  });

  it("refuses duplicate, foreign and unknown outcome IDs or values", () => {
    for (const extra of [
      fixture.review.regions[0]!,
      {
        regionId: "00000000-0000-4000-8000-000000000099",
        outcome: "missing" as const,
      },
    ]) {
      expect(
        assembleReplacementRegions(
          history,
          {
            ...fixture.review,
            regions: [...fixture.review.regions, extra],
          },
          fixture.commit,
          time,
          trust(),
        ),
      ).toEqual({ status: "refused", reason: "invalid_review" });
    }
    const review = {
      ...fixture.review,
      regions: fixture.review.regions.map((o) =>
        o.regionId === revenue!.id ? { ...o, outcome: "proposed" as never } : o,
      ),
    };
    expect(
      assembleReplacementRegions(
        history,
        review,
        fixture.commit,
        time,
        trust(),
      ),
    ).toEqual({
      status: "refused",
      reason: "invalid_review",
    });
  });

  it("retains original output order when review or decision order changes, without modifying inputs", () => {
    const review = {
      ...fixture.review,
      regions: [...fixture.review.regions].reverse(),
    };
    const decisions = [...fixture.commit.decisions].reverse();
    const commit = {
      ...fixture.commit,
      decisions,
      confirmationDigest: refreshConfirmationDigest(review, decisions),
    };
    const evidence = trust();
    const before = structuredClone({ review, commit, evidence });
    const result = assembleReplacementRegions(
      history,
      review,
      commit,
      time,
      evidence,
    );
    const original = assembleReplacementRegions(
      history,
      fixture.review,
      fixture.commit,
      time,
      trust(),
    );
    expect(result).toEqual(original);
    expect(result.status).toBe("complete");
    expect({ review, commit, evidence }).toEqual(before);
  });

  it("keeps accepted text in box display mode and converts a redrawn text region to a clean manual box", () => {
    const edited = applyPageEdit(
      history,
      pageHead(history),
      {
        kind: "set_region_shape",
        groupId: base.groups[0]!.id,
        regionId: revenue!.id,
        shape: "box",
      },
      time,
    );
    if (!edited.ok) throw Error(edited.reason);
    const review = { ...fixture.review, baseHead: pageHead(edited.history) };
    const position = { x: 2, y: 3, width: 4, height: 5 };
    const decisions = fixture.commit.decisions.map((d) =>
      d.regionId === qualification!.id
        ? { regionId: d.regionId, decision: "redraw" as const, box: position }
        : d,
    );
    const commit = {
      ...fixture.commit,
      expected: review.baseHead,
      decisions,
      confirmationDigest: refreshConfirmationDigest(review, decisions),
    };
    const result = assembleReplacementRegions(
      edited.history,
      review,
      commit,
      time,
      trustedEvidence(edited.history, review.capture),
    );
    if (result.status !== "complete") throw Error(result.status);
    const accepted = result.candidate.revision.groups[0]!.regions[0]!;
    expect(accepted).toMatchObject({
      id: revenue!.id,
      kind: "text",
      shape: "box",
      wordRange: { start: 40, end: 59 },
    });
    expect(accepted.box).toEqual(
      oneBoxFromLines(accepted.lineBoxes!, review.capture),
    );
    expect(accepted.remap?.fromRevision).toBe(edited.revision.revision);
    expect(result.candidate.revision.groups[1]!.regions[0]).toEqual({
      id: qualification!.id,
      kind: "box",
      shape: "box",
      box: position,
    });
  });

  it("refuses supplied malformed redraw geometry and confirmation evidence rather than using old positions", () => {
    for (const box of [
      { x: -1, y: 0, width: 1, height: 1 },
      { x: 0, y: 0, width: 0, height: 1 },
      { x: 0.5, y: 0, width: 1, height: 1 },
      { x: fixture.review.capture.width, y: 0, width: 1, height: 1 },
    ]) {
      const decisions = fixture.commit.decisions.map((d) =>
        d.decision === "redraw" ? { ...d, box } : d,
      );
      expect(
        assembleReplacementRegions(
          history,
          fixture.review,
          withDecisions(decisions),
          time,
          trust(),
        ),
      ).toEqual({ status: "refused", reason: "invalid_review" });
    }
    const review = structuredClone(fixture.review);
    const outcome = review.regions.find((o) => o.regionId === revenue!.id)!;
    if (outcome.outcome !== "remapped") throw Error("fixture changed");
    outcome.confirmation = {
      ...outcome.confirmation,
      raster: { ...outcome.confirmation.raster, width: 1 },
    };
    expect(
      assembleReplacementRegions(
        history,
        review,
        {
          ...fixture.commit,
          confirmationDigest: refreshConfirmationDigest(
            review,
            fixture.commit.decisions,
          ),
        },
        time,
        trust(),
      ),
    ).toEqual({ status: "refused", reason: "invalid_review" });
  });

  it("refuses stale head, cancel and unknown decisions", () => {
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        {
          ...fixture.commit,
          expected: { ...fixture.commit.expected, revision: 1 },
        },
        time,
        trust(),
      ),
    ).toEqual({ status: "refused", reason: "stale_head" });
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        { ...fixture.commit, action: "cancel" },
        time,
      ),
    ).toEqual({ status: "refused", reason: "cancelled" });
    const decisions = fixture.commit.decisions.map((d) =>
      d.regionId === revenue!.id
        ? { regionId: d.regionId, decision: "keep_old" as never }
        : d,
    );
    expect(
      assembleReplacementRegions(
        history,
        fixture.review,
        withDecisions(decisions),
        time,
        trust(),
      ),
    ).toEqual({ status: "refused", reason: "invalid_decision" });
  });

  it("can drop all missing regions without fabricating confirmations or losing group identity", () => {
    const review: RefreshReview = {
      ...fixture.review,
      regions: base.groups.flatMap((g) =>
        g.regions.map((r) => ({ regionId: r.id, outcome: "missing" as const })),
      ),
    };
    const decisions: RefreshDecision[] = review.regions.map((o) => ({
      regionId: o.regionId,
      decision: "remove",
    }));
    const commit = {
      ...fixture.commit,
      decisions,
      confirmationDigest: refreshConfirmationDigest(review, decisions),
    };
    const result = assembleReplacementRegions(history, review, commit, time);
    if (result.status !== "complete") throw Error(result.status);
    expect(result.candidate.revision.groups).toEqual(
      base.groups.map((g) => ({ id: g.id, name: g.name, regions: [] })),
    );
    expect(result.candidate.revision.removals).toEqual(
      base.groups.flatMap((g) =>
        g.regions.map((r) => ({
          groupId: g.id,
          regionId: r.id,
          reason: "missing_on_capture",
        })),
      ),
    );
  });
});

describe("absent position and empty history diagnostics", () => {
  it("reports absent accepted outcomes and empty confirmation geometry as missing positions", () => {
    const missing: ReplacementReview = {
      ...fixture.review,
      regions: fixture.review.regions.filter((o) => o.regionId !== revenue!.id),
    };
    const empty: ReplacementReview = {
      ...fixture.review,
      regions: fixture.review.regions.map((o) =>
        o.regionId === revenue!.id && o.outcome === "remapped"
          ? { ...o, confirmation: { ...o.confirmation, geometry: [] } }
          : o,
      ),
    };
    for (const review of [missing, empty]) {
      expect(
        assembleReplacementRegions(
          history,
          review,
          fixture.commit,
          time,
          trust(),
        ),
      ).toEqual({
        status: "incomplete",
        unresolved: [{ regionId: revenue!.id, reason: "missing_position" }],
      });
    }
  });

  it("preserves an already empty group and refuses a foreign decision on an empty region set", () => {
    const empty = createPage({
      pageId: base.pageId,
      sourceId: base.sourceId,
      capture: base.capture,
      savedAt: time,
    });
    const group = applyPageEdit(
      empty,
      pageHead(empty),
      {
        kind: "add_group",
        groupId: base.groups[0]!.id,
        name: "Empty group",
      },
      time,
    );
    if (!group.ok) throw Error(group.reason);
    const review: RefreshReview = {
      baseHead: pageHead(group.history),
      capture: fixture.review.capture,
      regions: [],
    };
    const commit: RefreshCommit = {
      action: "save",
      expected: review.baseHead,
      capture: review.capture,
      decisions: [],
      confirmationDigest: refreshConfirmationDigest(review, []),
    };
    const result = assembleReplacementRegions(
      group.history,
      review,
      commit,
      time,
    );
    if (result.status !== "complete") throw Error(result.status);
    expect(result.candidate.revision.groups).toEqual(group.revision.groups);
    const decisions: RefreshDecision[] = [
      { regionId: revenue!.id, decision: "remove" },
    ];
    expect(
      assembleReplacementRegions(
        group.history,
        review,
        {
          ...commit,
          decisions,
          confirmationDigest: refreshConfirmationDigest(review, decisions),
        },
        time,
      ),
    ).toEqual({ status: "refused", reason: "invalid_decision" });
  });
});

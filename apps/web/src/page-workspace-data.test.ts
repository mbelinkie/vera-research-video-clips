import { refreshConfirmationDigest } from "../../../packages/contracts/src/page-revision.ts";
import {
  ResearchRequestError,
  ResearchScopeError,
} from "./research-library-data.ts";
import { pagePictureSubtitle } from "./lifted/page-workspace-values.ts";
import { describe, expect, it, vi } from "vitest";
import {
  DisplayPageSchema,
  OwnPageReviewSchema,
  readOwnPageReview,
  prepareOwnPageReview,
  reviewRasterPath,
  matchesReviewRaster,
  reviewConfirmationDigest,
  saveOwnPageReview,
  cancelOwnPageReview,
  type ReviewDecision,
  hasConflictingSavedHead,
  hasNewerSavedPage,
  pageRasterPath,
  canRetryPageRaster,
  matchesPageRaster,
  readSourcePage,
  editDisplayedPage,
  enrichDisplayedPageConfirmation,
  sameDisplayedHead,
  sameDisplayedPage,
} from "./page-workspace-data.ts";

const pageId = "10000000-0000-4000-8000-000000000000";
const projectId = "20000000-0000-4000-8000-000000000000";
const sourceId = "30000000-0000-4000-8000-000000000000";
const captureId = "40000000-0000-4000-8000-000000000000";
const groupId = "50000000-0000-4000-8000-000000000000";
const regionId = "60000000-0000-4000-8000-000000000000";
const hash = "sha256:" + "a".repeat(64);
const head = { revision: 2, revisionHash: hash };
const saved = {
  kind: "page",
  id: pageId,
  projectId,
  sourceId,
  head,
  revision: {
    schema: "vera.page-revision.v1",
    pageId,
    sourceId,
    ...head,
    capture: { captureId, rasterDigest: hash, width: 800, height: 1200 },
    groups: [
      {
        id: groupId,
        name: "Actual group",
        regions: [
          {
            id: regionId,
            kind: "box",
            shape: "box",
            box: { x: 10, y: 20, width: 50, height: 40 },
          },
        ],
      },
    ],
  },
};
describe("saved Page display data", () => {
  it("uses the source-bound receipt and exact revision raster", async () => {
    const request = vi.fn(async () => Response.json(saved));
    const signal = new AbortController().signal;
    const result = await readSourcePage(request, projectId, sourceId, signal);
    expect(result?.revision.groups[0]?.name).toBe("Actual group");
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/sources/${sourceId}/page?includeCaptureMetadata=1`,
      { signal },
      undefined,
    );
    expect(pageRasterPath(result!)).toBe(
      `/api/projects/${projectId}/pages/${pageId}/revisions/2/raster?revisionHash=${encodeURIComponent(hash)}`,
    );
  });
  it("keeps only valid capture-bound confirmation metadata and accepts legacy receipts", async () => {
    const captureMetadata = {
      captureId,
      confirmedAt: "2026-11-20T14:05:00.000Z",
    };
    const result = await readSourcePage(
      async () => Response.json({ ...saved, captureMetadata }),
      projectId,
      sourceId,
      new AbortController().signal,
    );
    expect(result).toEqual({ ...saved, captureMetadata });
    expect(DisplayPageSchema.parse(saved)).toEqual(saved);
    for (const invalid of [
      { ...captureMetadata, captureId: groupId },
      { ...captureMetadata, confirmedAt: "2026-11-20" },
      { ...captureMetadata, confirmedAt: "not a date" },
      { ...captureMetadata, confirmedAt: "2026-11-20T14:05:00" },
    ]) {
      expect(
        DisplayPageSchema.safeParse({ ...saved, captureMetadata: invalid })
          .success,
      ).toBe(false);
    }
  });
  it("enriches an adopted receipt only from its exact scoped head and capture", () => {
    const adopted = DisplayPageSchema.parse(saved);
    const metadata = { captureId, confirmedAt: "2026-12-20T06:12:00.000Z" };
    const current = DisplayPageSchema.parse({
      ...saved,
      captureMetadata: metadata,
    });
    expect(pagePictureSubtitle(adopted, "ready")).toBe(
      "Page picture · revision 2",
    );
    const enriched = enrichDisplayedPageConfirmation(adopted, current);
    expect(pagePictureSubtitle(enriched, "ready")).toBe(
      "Page picture · Picture confirmed, 20 Dec 2026, 6:12 am UTC",
    );
    expect(enriched.revision).toBe(adopted.revision);
    expect(adopted.captureMetadata).toBeUndefined();
    const oldHead = { revision: 1, revisionHash: "sha256:" + "b".repeat(64) };
    const wrongCapture = { ...current.revision.capture, captureId: groupId };
    const late = {
      ...current,
      captureMetadata: { ...metadata, confirmedAt: "2026-12-19T00:00:00.000Z" },
    };
    for (const read of [
      null,
      adopted,
      { ...current, projectId: groupId },
      { ...current, sourceId: groupId },
      { ...current, id: groupId },
      {
        ...current,
        head: oldHead,
        revision: { ...current.revision, ...oldHead },
      },
      { ...current, head: { ...head, revisionHash: oldHead.revisionHash } },
      {
        ...current,
        captureMetadata: { ...metadata, captureId: groupId },
        revision: { ...current.revision, capture: wrongCapture },
      },
      // Exercise the capture receipt guard independently of the metadata ID.
      { ...current, revision: { ...current.revision, capture: wrongCapture } },
      {
        ...current,
        revision: {
          ...current.revision,
          capture: {
            ...current.revision.capture,
            rasterDigest: oldHead.revisionHash,
          },
        },
      },
      ...(["width", "height"] as const).map((dimension) => ({
        ...current,
        revision: {
          ...current.revision,
          capture: {
            ...current.revision.capture,
            [dimension]: current.revision.capture[dimension] + 1,
          },
        },
      })),
      { ...current, captureMetadata: { ...metadata, captureId: groupId } },
    ]) {
      expect(enrichDisplayedPageConfirmation(adopted, read)).toBe(adopted);
      expect(enrichDisplayedPageConfirmation(enriched, read)).toBe(enriched);
    }
    expect(enrichDisplayedPageConfirmation(enriched, late)).toBe(enriched);
  });
  it("requires the exact decoded native raster dimensions", () => {
    const page = DisplayPageSchema.parse(saved);
    expect(matchesPageRaster(page, 800, 1200)).toBe(true);
    expect(matchesPageRaster(page, 1200, 800)).toBe(false);
    expect(matchesPageRaster(page, 400, 600)).toBe(false);
    expect(matchesPageRaster(page, 799, 1200)).toBe(false);
    expect(matchesPageRaster(page, 800, 1199)).toBe(false);
  });
  it("rejects wrong source and malformed or out-of-raster geometry", async () => {
    await expect(
      readSourcePage(
        async () => Response.json(saved),
        projectId,
        captureId,
        new AbortController().signal,
      ),
    ).rejects.toThrow("does not belong");
    expect(
      DisplayPageSchema.safeParse({ ...saved, head: { ...head, revision: 3 } })
        .success,
    ).toBe(false);
    const wrong = structuredClone(saved);
    wrong.revision.groups[0]!.regions[0]!.box.width = 900;
    expect(DisplayPageSchema.safeParse(wrong).success).toBe(false);
  });
  it("accepts a genuinely absent Page", async () => {
    await expect(
      readSourcePage(
        async () => Response.json(null),
        projectId,
        sourceId,
        new AbortController().signal,
      ),
    ).resolves.toBeNull();
  });
  it("rejects a receipt for another project with the correct source", async () => {
    await expect(
      readSourcePage(
        async () => Response.json(saved),
        captureId,
        sourceId,
        new AbortController().signal,
      ),
    ).rejects.toThrow("does not belong");
  });
  it("rejects mismatched revision identity and digest independently", () => {
    for (const revision of [
      { ...saved.revision, pageId: captureId },
      { ...saved.revision, sourceId: captureId },
      { ...saved.revision, revisionHash: "sha256:" + "b".repeat(64) },
    ]) {
      expect(DisplayPageSchema.safeParse({ ...saved, revision }).success).toBe(
        false,
      );
    }
  });
  it("compares the exact immutable head within its project, source and Page", () => {
    const active = DisplayPageSchema.parse(saved);
    const newHead = { revision: 3, revisionHash: "sha256:" + "b".repeat(64) };
    const latest = DisplayPageSchema.parse({
      ...saved,
      head: newHead,
      revision: { ...saved.revision, ...newHead },
    });
    expect(sameDisplayedHead(active, structuredClone(active))).toBe(true);
    expect(sameDisplayedPage(active, latest)).toBe(true);
    expect(sameDisplayedHead(active, latest)).toBe(false);
    expect(hasNewerSavedPage(active, latest)).toBe(true);
    expect(hasNewerSavedPage(latest, active)).toBe(false);
    for (const other of [
      { ...latest, projectId: captureId },
      { ...latest, sourceId: captureId },
      { ...latest, id: captureId },
    ]) {
      expect(sameDisplayedPage(active, other)).toBe(false);
      expect(hasNewerSavedPage(active, other)).toBe(false);
    }
    for (const conflicting of [
      { ...latest, head: { ...newHead, revision: 2 } },
      { ...latest, head: { ...newHead, revisionHash: hash } },
    ]) {
      expect(hasConflictingSavedHead(active, conflicting)).toBe(true);
      expect(sameDisplayedHead(active, conflicting)).toBe(false);
      expect(hasNewerSavedPage(active, conflicting)).toBe(false);
    }
  });
  it("refuses ambiguous IDs and line geometry outside its region", () => {
    const group = saved.revision.groups[0]!;
    const box = group.regions[0]!;
    const withRegions = (regions: unknown[]) => ({
      ...saved,
      revision: { ...saved.revision, groups: [{ ...group, regions }] },
    });
    expect(DisplayPageSchema.safeParse(withRegions([box, box])).success).toBe(
      false,
    );
    expect(
      DisplayPageSchema.safeParse(withRegions([{ ...box, id: groupId }]))
        .success,
    ).toBe(false);
    expect(
      DisplayPageSchema.safeParse(
        withRegions([{ ...box, lineBoxes: [box.box] }]),
      ).success,
    ).toBe(false);
    const text = {
      ...box,
      kind: "text",
      shape: "lines",
      lineBoxes: [{ x: 12, y: 22, width: 30, height: 10 }],
    };
    expect(DisplayPageSchema.safeParse(withRegions([text])).success).toBe(true);
    expect(
      DisplayPageSchema.safeParse(withRegions([{ ...text, lineBoxes: [] }]))
        .success,
    ).toBe(false);
    expect(
      DisplayPageSchema.safeParse(
        withRegions([
          { ...text, lineBoxes: [{ x: 0, y: 22, width: 30, height: 10 }] },
        ]),
      ).success,
    ).toBe(false);
  });
});

const own = OwnPageReviewSchema.parse({
  projectId,
  sourceId,
  pageId,
  reviewId: "70000000-0000-4000-8000-000000000000",
  expectedSourceVersion: 7,
  review: {
    baseHead: head,
    capture: {
      captureId: "80000000-0000-4000-8000-000000000000",
      rasterDigest: "sha256:" + "b".repeat(64),
      width: 400,
      height: 600,
    },
    regions: [{ regionId, outcome: "missing" }],
  },
});
const page = DisplayPageSchema.parse(saved);
const redraw: ReviewDecision = {
  regionId,
  decision: "redraw",
  box: { x: 10, y: 20, width: 100, height: 200 },
};
const refresh = `/api/projects/${projectId}/pages/${pageId}/refresh`;
describe("own Page recapture review wire boundary", () => {
  const bare = {
    reviewId: own.reviewId,
    expectedSourceVersion: own.expectedSourceVersion,
    review: own.review,
  };

  it("prepares the exact replacement and returns the named own review", async () => {
    const request = vi.fn(async () => Response.json(bare));
    const prepared = await prepareOwnPageReview(
      request,
      page,
      7,
      own.review.capture,
    );
    expect(prepared).toEqual(own);
    expect(request).toHaveBeenCalledExactlyOnceWith(
      refresh + "/reviews",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedSourceVersion: 7,
          expected: head,
          capture: own.review.capture,
        }),
      },
      undefined,
    );
    // No follow-up GET may replace the ID returned by POST.
    expect(await reviewConfirmationDigest(prepared.review, [redraw])).toBe(
      refreshConfirmationDigest(bare.review, [redraw]),
    );
    const sameBytes = {
      ...page.revision.capture,
      captureId: own.review.capture.captureId,
    };
    const identicalRaster = {
      ...bare,
      review: { ...bare.review, capture: sameBytes },
    };
    expect(
      await prepareOwnPageReview(
        async () => Response.json(identicalRaster),
        page,
        7,
        sameBytes,
      ),
    ).toEqual({
      ...own,
      review: identicalRaster.review,
    });
  });

  it("preserves prepared outcome order and snapshots the dispatched Page and capture", async () => {
    const secondId = "90000000-0000-4000-8000-000000000000";
    const displayed = DisplayPageSchema.parse(page);
    const group = displayed.revision.groups[0]!;
    group.regions.push({ ...group.regions[0]!, id: secondId });
    const replacement = { ...own.review.capture };
    const review = {
      ...own.review,
      regions: [
        { regionId: secondId, outcome: "ambiguous" as const },
        ...own.review.regions,
      ],
    };
    const request = vi.fn(async () => {
      // A later caller update must not redefine the already dispatched command.
      displayed.head.revision += 1;
      group.regions.pop();
      replacement.width += 1;
      return Response.json({ ...bare, review });
    });
    const prepared = await prepareOwnPageReview(
      request,
      displayed,
      7,
      replacement,
    );
    expect(prepared).toEqual({ ...own, review });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      refresh + "/reviews",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedSourceVersion: 7,
          expected: head,
          capture: own.review.capture,
        }),
      },
      undefined,
    );
    const decisions = [
      redraw,
      { regionId: secondId, decision: "remove" as const },
    ];
    expect(await reviewConfirmationDigest(prepared.review, decisions)).toBe(
      refreshConfirmationDigest(review, decisions),
    );
  });

  it("rejects mismatched prepared capture and source version receipts", async () => {
    for (const invalid of [
      { ...bare, expectedSourceVersion: 8 },
      ...[
        { captureId: groupId },
        { rasterDigest: "sha256:" + "f".repeat(64) },
        { width: own.review.capture.width + 1 },
        { height: own.review.capture.height + 1 },
      ].map((change) => ({
        ...bare,
        review: {
          ...bare.review,
          capture: { ...bare.review.capture, ...change },
        },
      })),
    ]) {
      await expect(
        prepareOwnPageReview(
          async () => Response.json(invalid),
          page,
          7,
          own.review.capture,
        ),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
  });

  it("rejects stale, malformed or lossy bare prepare receipts", async () => {
    for (const invalid of [
      null,
      own,
      { ...bare, reviewId: "not-an-id" },
      { ...bare, unexpected: true },
      ...[
        { baseHead: { ...head, revision: 1 } },
        {
          baseHead: { ...head, revisionHash: own.review.capture.rasterDigest },
        },
        { regions: [] },
        { regions: [...own.review.regions, ...own.review.regions] },
        { regions: [{ regionId: groupId, outcome: "missing" }] },
        { regions: [{ regionId, outcome: "carried_over", confirmation: {} }] },
        { regions: [{ regionId, outcome: "missing", unexpected: true }] },
      ].map((change) => ({ ...bare, review: { ...bare.review, ...change } })),
    ]) {
      await expect(
        prepareOwnPageReview(
          async () => Response.json(invalid),
          page,
          7,
          own.review.capture,
        ),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
  });

  it("rejects invalid prepare requests before transport", async () => {
    const request = vi.fn(async () => Response.json(bare));
    for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(
        prepareOwnPageReview(request, page, version, own.review.capture),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
    for (const capture of [
      page.revision.capture,
      { ...own.review.capture, captureId: "invalid" },
      { ...own.review.capture, rasterDigest: "invalid" },
      { ...own.review.capture, width: 0 },
      { ...own.review.capture, height: Number.MAX_SAFE_INTEGER + 1 },
      { ...own.review.capture, unexpected: true },
    ]) {
      await expect(
        prepareOwnPageReview(request, page, 7, capture),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
    for (const invalidPage of [
      { ...page, projectId: "invalid" },
      { ...page, sourceId: groupId },
      { ...page, id: groupId },
      { ...page, head: { ...head, revision: 1 } },
      { ...page, head: { ...head, revisionHash: "invalid" } },
      { ...page, head: { ...head, unexpected: true } },
    ]) {
      await expect(
        prepareOwnPageReview(request, invalidPage, 7, own.review.capture),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
    expect(request).not.toHaveBeenCalled();
  });

  it("preserves typed HTTP conflicts and authorization failures across all four calls", async () => {
    for (const status of [409, 403, 404]) {
      const message =
        status === 409 ? "Page head changed." : "Review unavailable.";
      const request = vi.fn(async () =>
        Response.json(
          { error: { code: "test_error", message, retryable: false } },
          { status },
        ),
      );
      const calls = [
        () => prepareOwnPageReview(request, page, 7, own.review.capture),
        () => readOwnPageReview(request, page, new AbortController().signal),
        () => saveOwnPageReview(request, page, own, [redraw], "stale-key"),
        () => cancelOwnPageReview(request, page, own),
      ];
      for (const [index, call] of calls.entries()) {
        const error = await call().catch((error: unknown) => error);
        expect(error).toBeInstanceOf(ResearchRequestError);
        expect(error).toMatchObject({ status, message });
        expect(request).toHaveBeenCalledTimes(index + 1);
      }
    }
  });

  it("reads only the scoped envelope or explicit null and uses exact review raster path", async () => {
    const request = vi.fn(async () => Response.json(own));
    const signal = new AbortController().signal;
    expect(await readOwnPageReview(request, page, signal)).toEqual(own);
    expect(request).toHaveBeenCalledWith(
      refresh + "/reviews",
      { signal },
      undefined,
    );
    expect(reviewRasterPath(own)).toBe(
      refresh + "/reviews/" + own.reviewId + "/raster",
    );
    expect(matchesReviewRaster(own, 400, 600)).toBe(true);
    expect(matchesReviewRaster(own, 800, 1200)).toBe(false);
    expect(
      await readOwnPageReview(async () => Response.json(null), page, signal),
    ).toBeNull();
    await expect(
      readOwnPageReview(
        async () => Response.json(null, { status: 403 }),
        page,
        signal,
      ),
    ).rejects.toMatchObject({ status: 403 });
    const controller = new AbortController();
    await expect(
      readOwnPageReview(
        async () => {
          controller.abort();
          return Response.json(own);
        },
        page,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
  it("rejects foreign, stale, lossy, duplicate and unsupported review receipts", async () => {
    for (const invalid of [
      { ...own, projectId: captureId },
      { ...own, sourceId: captureId },
      { ...own, pageId: captureId },
      { ...own, expectedSourceVersion: 0 },
      { ...own, review: { ...own.review, baseHead: { ...head, revision: 1 } } },
      {
        ...own,
        review: {
          ...own.review,
          baseHead: { ...head, revisionHash: own.review.capture.rasterDigest },
        },
      },
      { ...own, review: { ...own.review, capture: page.revision.capture } },
      {
        ...own,
        review: { ...own.review, capture: { ...own.review.capture, width: 0 } },
      },
      {
        ...own,
        review: {
          ...own.review,
          capture: {
            ...own.review.capture,
            width: Number.MAX_SAFE_INTEGER + 1,
          },
        },
      },
      { ...own, review: { ...own.review, regions: [] } },
      {
        ...own,
        review: {
          ...own.review,
          regions: [...own.review.regions, ...own.review.regions],
        },
      },
      {
        ...own,
        review: {
          ...own.review,
          regions: [{ regionId: groupId, outcome: "missing" }],
        },
      },
      {
        ...own,
        review: {
          ...own.review,
          regions: [{ regionId, outcome: "carried_over", confirmation: {} }],
        },
      },
      {
        ...own,
        review: {
          ...own.review,
          regions: [{ regionId, outcome: "missing", unexpected: true }],
        },
      },
    ])
      await expect(
        readOwnPageReview(
          async () => Response.json(invalid),
          page,
          new AbortController().signal,
        ),
      ).rejects.toBeInstanceOf(ResearchScopeError);
  });
  it("matches pinned canonical digest including outcome order and decision sorting", async () => {
    const body = {
      ...own.review,
      regions: [
        { regionId: groupId, outcome: "ambiguous" as const },
        ...own.review.regions,
      ],
    };
    const remove = { regionId: groupId, decision: "remove" as const };
    expect(await reviewConfirmationDigest(body, [redraw, remove])).toBe(
      refreshConfirmationDigest(body, [remove, redraw]),
    );
    expect(await reviewConfirmationDigest(body, [remove, redraw])).toBe(
      await reviewConfirmationDigest(body, [redraw, remove]),
    );
    expect(
      await reviewConfirmationDigest(
        { ...body, regions: [...body.regions].reverse() },
        [redraw, remove],
      ),
    ).not.toBe(await reviewConfirmationDigest(body, [redraw, remove]));
    expect(
      await reviewConfirmationDigest(body, [
        {
          ...redraw,
          decision: "redraw",
          box: { x: 11, y: 20, width: 100, height: 200 },
        },
        remove,
      ]),
    ).not.toBe(await reviewConfirmationDigest(body, [redraw, remove]));
    expect(await reviewConfirmationDigest({ ...body, regions: [] }, [])).toBe(
      refreshConfirmationDigest({ ...body, regions: [] }, []),
    );
  });
  it("writes an exact save payload and rejects incorrect receipt or incomplete decisions", async () => {
    const nextHead = { revision: 3, revisionHash: "sha256:" + "d".repeat(64) };
    const next = {
      ...saved,
      head: nextHead,
      revision: { ...saved.revision, ...nextHead, capture: own.review.capture },
    };
    const request = vi.fn(async () => Response.json(next));
    expect(
      await saveOwnPageReview(request, page, own, [redraw], "retry-key"),
    ).toEqual(next);
    const expected = {
      action: "save",
      expectedSourceVersion: 7,
      expected: head,
      capture: own.review.capture,
      reviewId: own.reviewId,
      confirmationDigest: refreshConfirmationDigest(own.review, [redraw]),
      decisions: [redraw],
      idempotencyKey: "retry-key",
    };
    expect(request).toHaveBeenCalledWith(
      refresh,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(expected),
      },
      undefined,
    );
    await saveOwnPageReview(request, page, own, [redraw], "retry-key");
    expect(request.mock.calls[0]).toEqual(request.mock.calls[1]);
    request.mockClear();
    for (const decisions of [
      [],
      [redraw, redraw],
      [{ regionId: groupId, decision: "remove" as const }],
      [
        {
          ...redraw,
          decision: "redraw" as const,
          box: { x: 399, y: 0, width: 2, height: 1 },
        },
      ],
    ]) {
      await expect(
        saveOwnPageReview(request, page, own, decisions, "retry-key"),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
    expect(request).not.toHaveBeenCalled();
    for (const invalid of [
      null,
      saved,
      { ...next, projectId: groupId },
      {
        ...next,
        revision: {
          ...next.revision,
          capture: { ...own.review.capture, width: 401 },
        },
      },
    ]) {
      await expect(
        saveOwnPageReview(
          async () => Response.json(invalid),
          page,
          own,
          [redraw],
          "retry-key",
        ),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
  });
  it("cancels only the named review and requires a cancellation receipt", async () => {
    const request = vi.fn(async () => Response.json({ cancelled: true }));
    expect(await cancelOwnPageReview(request, page, own)).toEqual({
      cancelled: true,
    });
    expect(request).toHaveBeenCalledWith(
      refresh,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "cancel", reviewId: own.reviewId }),
      },
      undefined,
    );
    await expect(
      cancelOwnPageReview(
        async () => Response.json({ cancelled: false }),
        page,
        own,
      ),
    ).rejects.toThrow();
    await expect(
      cancelOwnPageReview(request, { ...page, projectId: groupId }, own),
    ).rejects.toBeInstanceOf(ResearchScopeError);
  });
});

describe("Page picture group edits", () => {
  const active = DisplayPageSchema.parse(saved);
  const nextHead = { revision: 3, revisionHash: "sha256:" + "b".repeat(64) };
  const rename = { kind: "rename_group", groupId, name: "Renamed" } as const;
  const next = {
    ...active,
    head: nextHead,
    revision: {
      ...active.revision,
      ...nextHead,
      groups: [{ ...active.revision.groups[0]!, name: "Renamed" }],
    },
  };
  it("uses the displayed head for an atomic edit and verifies the scoped receipt", async () => {
    const request = vi.fn(async () => Response.json(next));
    const signal = new AbortController().signal;
    expect(
      await editDisplayedPage(request, active, rename, "edit-1", signal),
    ).toEqual(next);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/pages/${pageId}/edits`,
      expect.objectContaining({
        method: "POST",
        signal,
        body: JSON.stringify({
          expected: head,
          edit: rename,
          idempotencyKey: "edit-1",
        }),
      }),
      undefined,
    );
    for (const invalid of [
      { ...next, projectId: captureId },
      {
        ...next,
        sourceId: captureId,
        revision: { ...next.revision, sourceId: captureId },
      },
      {
        ...next,
        id: captureId,
        revision: { ...next.revision, pageId: captureId },
      },
      {
        ...next,
        head: { ...nextHead, revision: 4 },
        revision: { ...next.revision, revision: 4 },
      },
      {
        ...next,
        head: { ...nextHead, revisionHash: active.head.revisionHash },
        revision: { ...next.revision, revisionHash: active.head.revisionHash },
      },
      active,
      {
        ...next,
        revision: {
          ...next.revision,
          capture: {
            ...next.revision.capture,
            rasterDigest: nextHead.revisionHash,
          },
        },
      },
      {
        ...next,
        revision: { ...next.revision, groups: active.revision.groups },
      },
    ]) {
      await expect(
        editDisplayedPage(
          async () => Response.json(invalid),
          active,
          rename,
          "edit-1",
          signal,
        ),
      ).rejects.toThrow();
    }
  });
  it("rejects a successful response after cancellation and a stale-head refusal", async () => {
    const controller = new AbortController();
    await expect(
      editDisplayedPage(
        async () => {
          controller.abort();
          return Response.json(next);
        },
        active,
        rename,
        "edit-1",
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
    await expect(
      editDisplayedPage(
        async () =>
          Response.json(
            {
              error: {
                code: "conflict",
                message: "Saved Page changed.",
                retryable: false,
              },
            },
            { status: 409 },
          ),
        active,
        rename,
        "edit-2",
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ status: 409 });
  });
  it("does not submit an unknown target, empty name or aborted edit", async () => {
    const request = vi.fn(async () => Response.json(next));
    const signal = new AbortController().signal;
    await expect(
      editDisplayedPage(
        request,
        active,
        { ...rename, groupId: captureId },
        "edit-1",
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      editDisplayedPage(
        request,
        active,
        { ...rename, name: " " },
        "edit-1",
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      editDisplayedPage(request, active, rename, "edit-1", AbortSignal.abort()),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it("validates move and both removal operations against the exact expected group projection", async () => {
    const target = { id: captureId, name: "Other", regions: [] };
    const original = active.revision.groups[0]!;
    const base = {
      ...active,
      revision: { ...active.revision, groups: [original, target] },
    };
    const cases = [
      [
        { kind: "move_region", groupId, regionId, toGroupId: target.id },
        [
          { ...original, regions: [] },
          { ...target, regions: original.regions },
        ],
      ],
      [
        {
          kind: "move_region",
          groupId,
          regionId,
          newGroup: { groupId: projectId, name: "New" },
        },
        [
          { ...original, regions: [] },
          target,
          { id: projectId, name: "New", regions: original.regions },
        ],
      ],
      [
        { kind: "remove_region", groupId, regionId },
        [{ ...original, regions: [] }, target],
      ],
      [{ kind: "remove_group", groupId }, [target]],
    ] as const;
    for (const [edit, groups] of cases) {
      const receipt = {
        ...base,
        head: nextHead,
        revision: { ...base.revision, ...nextHead, groups },
      };
      expect(
        await editDisplayedPage(
          async () => Response.json(receipt),
          base,
          edit,
          "edit-2",
          new AbortController().signal,
        ),
      ).toEqual(receipt);
    }
  });
});

it("admits a failed raster retry only for the pinned Page and its exact selected revision", () => {
  const page = DisplayPageSchema.parse(saved);
  expect(canRetryPageRaster(page, page, true, false)).toBe(true);
  expect(canRetryPageRaster(page, page, false, false)).toBe(false);
  expect(canRetryPageRaster(page, page, true, true)).toBe(false);
  expect(
    canRetryPageRaster(page, { ...page, sourceId: projectId }, true, false),
  ).toBe(false);
  expect(
    canRetryPageRaster(
      page,
      {
        ...page,
        head: { ...page.head, revisionHash: "sha256:" + "b".repeat(64) },
      },
      true,
      false,
    ),
  ).toBe(false);
  const nextHead = { revision: 3, revisionHash: "sha256:" + "b".repeat(64) };
  const next = DisplayPageSchema.parse({
    ...saved,
    head: nextHead,
    revision: { ...saved.revision, ...nextHead },
  });
  expect(canRetryPageRaster(page, next, true, false)).toBe(true);
  expect(canRetryPageRaster(next, page, true, false)).toBe(false);
  expect(canRetryPageRaster(null, page, true, false)).toBe(false);
});

describe("drawn box edit receipts", () => {
  const active = DisplayPageSchema.parse(saved);
  const nextHead = { revision: 3, revisionHash: "sha256:" + "b".repeat(64) };
  const box = { x: 23, y: 44, width: 99, height: 101 };
  const region = {
    id: "70000000-0000-4000-8000-000000000000",
    kind: "box",
    shape: "box",
    box,
  } as const;
  const original = active.revision.groups[0]!;
  const newGroupId = "80000000-0000-4000-8000-000000000000";
  it("checks the exact resulting groups, ordering, geometry, and unchanged raster", async () => {
    const cases = [
      [
        { kind: "add_region", groupId, region },
        [{ ...original, regions: [...original.regions, region] }],
      ],
      [
        { kind: "add_group", groupId: newGroupId, name: "New", region },
        [original, { id: newGroupId, name: "New", regions: [region] }],
      ],
      [
        { kind: "set_region_geometry", groupId, regionId, box },
        [{ ...original, regions: [{ ...original.regions[0]!, box }] }],
      ],
    ] as const;
    for (const [edit, groups] of cases) {
      const result = {
        ...active,
        head: nextHead,
        revision: { ...active.revision, ...nextHead, groups },
      };
      const request = vi.fn(async () => Response.json(result));
      const signal = new AbortController().signal;
      expect(
        await editDisplayedPage(request, active, edit, "box", signal),
      ).toEqual(result);
      expect(request).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({
          body: JSON.stringify({
            expected: active.head,
            edit,
            idempotencyKey: "box",
          }),
          signal,
        }),
        undefined,
      );
      await expect(
        editDisplayedPage(
          async () =>
            Response.json({
              ...result,
              revision: { ...result.revision, groups: active.revision.groups },
            }),
          active,
          edit,
          "box",
          signal,
        ),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
  });
  it("refuses invalid geometry and duplicate or unknown identities before any write", async () => {
    const request = vi.fn(async () => Response.json(active));
    const cases = [
      { kind: "add_region", groupId, region: { ...region, id: regionId } },
      { kind: "add_group", groupId, name: "New", region },
      { kind: "add_group", groupId: newGroupId, name: " ", region },
      { kind: "add_group", groupId: region.id, name: "New", region },
      { kind: "add_region", groupId: newGroupId, region },
      {
        kind: "add_region",
        groupId,
        region: { ...region, box: { ...box, x: 800 } },
      },
      {
        kind: "set_region_geometry",
        groupId,
        regionId,
        box: { ...box, width: 0 },
      },
      { kind: "set_region_geometry", groupId, regionId: region.id, box },
    ] as const;
    for (const edit of cases)
      await expect(
        editDisplayedPage(
          request,
          active,
          edit,
          "box",
          new AbortController().signal,
        ),
      ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
});

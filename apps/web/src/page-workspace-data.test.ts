import { describe, expect, it, vi } from "vitest";
import {
  DisplayPageSchema,
  hasConflictingSavedHead,
  hasNewerSavedPage,
  pageRasterPath,
  matchesPageRaster,
  readSourcePage,
  editDisplayedPage,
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

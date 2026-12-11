import { describe, expect, it, vi } from "vitest";
import {
  DisplayPageSchema,
  pageRasterPath,
  readSourcePage,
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
      `/api/projects/${projectId}/sources/${sourceId}/page`,
      { signal },
      undefined,
    );
    expect(pageRasterPath(result!)).toBe(
      `/api/projects/${projectId}/pages/${pageId}/revisions/2/raster?revisionHash=${encodeURIComponent(hash)}`,
    );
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
});

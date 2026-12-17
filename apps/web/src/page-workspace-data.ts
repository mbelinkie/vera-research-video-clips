import { z } from "zod";
import {
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

// Browser projection of the server-only Page contract (its canonical revision
// reader uses node:crypto). Only validated, source-bound display fields are used.
const positive = z.number().int().positive();
const id = z.uuid();
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/u);
const rect = z.object({
  x: z.number().int().nonnegative(),
  y: z.number().int().nonnegative(),
  width: positive,
  height: positive,
});
const head = z.object({ revision: positive, revisionHash: digest });
const region = z
  .object({
    id,
    kind: z.enum(["text", "box"]),
    shape: z.enum(["lines", "box"]),
    box: rect,
    lineBoxes: z.array(rect).optional(),
  })
  .refine((r) =>
    r.kind === "box"
      ? r.shape === "box" && r.lineBoxes === undefined
      : !!r.lineBoxes?.length &&
        r.lineBoxes.every(
          (line) =>
            line.x >= r.box.x &&
            line.y >= r.box.y &&
            line.x + line.width <= r.box.x + r.box.width &&
            line.y + line.height <= r.box.y + r.box.height,
        ),
  );
export const DisplayPageSchema = z
  .object({
    kind: z.literal("page"),
    id,
    projectId: id,
    sourceId: id,
    head,
    captureMetadata: z
      .object({
        captureId: id,
        confirmedAt: z.iso.datetime(),
      })
      .optional(),
    revision: z.object({
      schema: z.literal("vera.page-revision.v1"),
      pageId: id,
      sourceId: id,
      revision: positive,
      revisionHash: digest,
      capture: z.object({
        captureId: id,
        rasterDigest: digest,
        width: positive,
        height: positive,
      }),
      groups: z.array(
        z.object({ id, name: z.string().min(1), regions: z.array(region) }),
      ),
    }),
  })
  .refine((p) => {
    const r = p.revision;
    const ids = r.groups.flatMap((group) => [
      group.id,
      ...group.regions.map((item) => item.id),
    ]);
    return (
      (!p.captureMetadata ||
        p.captureMetadata.captureId === r.capture.captureId) &&
      p.id === r.pageId &&
      p.sourceId === r.sourceId &&
      p.head.revision === r.revision &&
      p.head.revisionHash === r.revisionHash &&
      new Set(ids).size === ids.length &&
      r.groups.every((g) =>
        g.regions.every((item) =>
          [item.box, ...(item.lineBoxes ?? [])].every(
            (box) =>
              box.x + box.width <= r.capture.width &&
              box.y + box.height <= r.capture.height,
          ),
        ),
      )
    );
  }, "Page revision does not match its identity or capture.");
export type DisplayPage = z.infer<typeof DisplayPageSchema>;
export type DisplayPageRevision = DisplayPage["revision"];

// Compare source-bound receipts, never just revision numbers. The server still
// owns canonical hashing, authorization and the immutable revision history.
export function sameDisplayedPage(a: DisplayPage, b: DisplayPage): boolean {
  return (
    a.projectId === b.projectId && a.sourceId === b.sourceId && a.id === b.id
  );
}

export function sameDisplayedHead(a: DisplayPage, b: DisplayPage): boolean {
  return (
    sameDisplayedPage(a, b) &&
    a.head.revision === b.head.revision &&
    a.head.revisionHash === b.head.revisionHash
  );
}

export function hasNewerSavedPage(
  active: DisplayPage,
  latest: DisplayPage,
): boolean {
  return (
    sameDisplayedPage(active, latest) &&
    latest.head.revision > active.head.revision &&
    latest.head.revisionHash !== active.head.revisionHash
  );
}

export function hasConflictingSavedHead(
  active: DisplayPage,
  latest: DisplayPage,
): boolean {
  return (
    sameDisplayedPage(active, latest) &&
    !sameDisplayedHead(active, latest) &&
    (active.head.revision === latest.head.revision ||
      active.head.revisionHash === latest.head.revisionHash)
  );
}

export async function readSourcePage(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  signal: AbortSignal,
) {
  const page = await readResearch(
    request,
    projectPath(projectId) +
      "/sources/" +
      encodeURIComponent(sourceId) +
      "/page?includeCaptureMetadata=1",
    DisplayPageSchema.nullable(),
    { signal },
  );
  if (page && (page.projectId !== projectId || page.sourceId !== sourceId))
    throw new ResearchScopeError("Page does not belong to this source.");
  return page;
}

export function pageRasterPath(page: DisplayPage) {
  return (
    projectPath(page.projectId) +
    "/pages/" +
    encodeURIComponent(page.id) +
    "/revisions/" +
    page.revision.revision +
    "/raster?revisionHash=" +
    encodeURIComponent(page.revision.revisionHash)
  );
}

// The receipt describes native pixels, not the rendered CSS dimensions.
export function matchesPageRaster(
  page: DisplayPage,
  width: number,
  height: number,
): boolean {
  return (
    width === page.revision.capture.width &&
    height === page.revision.capture.height
  );
}

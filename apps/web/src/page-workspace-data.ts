import { z } from "zod";
import {
  projectPath,
  readResearch,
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
    r.kind === "box" ? r.shape === "box" : !!r.lineBoxes?.length,
  );
export const DisplayPageSchema = z
  .object({
    kind: z.literal("page"),
    id,
    projectId: id,
    sourceId: id,
    head,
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
    return (
      p.id === r.pageId &&
      p.sourceId === r.sourceId &&
      p.head.revision === r.revision &&
      p.head.revisionHash === r.revisionHash &&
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
      "/page",
    DisplayPageSchema.nullable(),
    { signal },
  );
  if (page && (page.projectId !== projectId || page.sourceId !== sourceId))
    throw new Error("Page does not belong to this source.");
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

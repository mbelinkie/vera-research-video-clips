// Server-only wire contracts. Page revision semantics remain owned by Timeline.
import { z } from "zod";
import {
  readPageRevision,
  PageRevisionError,
  type PageEdit,
} from "./page-revision.ts";

const Id = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
const Positive = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const Nonnegative = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Digest = z.string().regex(/^sha256:[0-9a-f]{64}$/u);
const Text = z.string().refine((s) => !s.includes("\0"));
const Name = Text.pipe(z.string().min(1).max(500)).refine(
  (s) => s.trim().length > 0,
);
const RetryKey = Text.pipe(z.string().trim().min(1).max(512));

export const PageHeadSchema = z.strictObject({
  revision: Positive,
  revisionHash: Digest,
});
export const PageCaptureRefSchema = z.strictObject({
  captureId: Id,
  rasterDigest: Digest,
  width: Positive,
  height: Positive,
});
const Rect = z.strictObject({
  x: Nonnegative,
  y: Nonnegative,
  width: Positive,
  height: Positive,
});
const WordRange = z
  .strictObject({
    start: Nonnegative,
    end: Nonnegative,
  })
  .refine((v) => v.start <= v.end, "Invalid word range.");
const Lines = z.array(Rect).min(1).max(200);

// A request may supply author-confirmed geometry, never a remap/evidence marker.
const Region = z.discriminatedUnion("kind", [
  z.strictObject({
    id: Id,
    kind: z.literal("box"),
    shape: z.literal("box"),
    box: Rect,
  }),
  z.strictObject({
    id: Id,
    kind: z.literal("text"),
    shape: z.enum(["lines", "box"]),
    box: Rect,
    lineBoxes: Lines,
    wordRange: WordRange.optional(),
  }),
]);
const Group = z.strictObject({
  id: Id,
  name: Name,
  regions: z.array(Region).max(500),
});
const Target = { groupId: Id, regionId: Id };
export const PageEditSchema = z
  .discriminatedUnion("kind", [
    z.strictObject({
      kind: z.literal("add_group"),
      groupId: Id,
      name: Name,
      region: Region.optional(),
    }),
    z.strictObject({
      kind: z.literal("rename_group"),
      groupId: Id,
      name: Name,
    }),
    z.strictObject({
      kind: z.literal("reorder_groups"),
      order: z.array(Id).max(500),
    }),
    z.strictObject({
      kind: z.literal("add_region"),
      groupId: Id,
      region: Region,
    }),
    z.strictObject({
      kind: z.literal("set_region_shape"),
      ...Target,
      shape: z.enum(["lines", "box"]),
    }),
    z
      .strictObject({
        kind: z.literal("set_region_geometry"),
        ...Target,
        box: Rect.optional(),
        lineBoxes: Lines.optional(),
        wordRange: WordRange.optional(),
      })
      .refine(
        (v) =>
          (v.box !== undefined &&
            v.lineBoxes === undefined &&
            v.wordRange === undefined) ||
          (v.box === undefined && v.lineBoxes !== undefined),
        "Supply box or line geometry.",
      ),
    z
      .strictObject({
        kind: z.literal("move_region"),
        ...Target,
        toGroupId: Id.optional(),
        newGroup: z.strictObject({ groupId: Id, name: Name }).optional(),
        index: Nonnegative.optional(),
      })
      .refine(
        (v) => (v.toGroupId === undefined) !== (v.newGroup === undefined),
        "Supply one move destination.",
      ),
    z.strictObject({ kind: z.literal("remove_region"), ...Target }),
    z.strictObject({ kind: z.literal("remove_group"), groupId: Id }),
    z.strictObject({
      kind: z.literal("restore_revision"),
      revision: Positive,
      revisionHash: Digest,
    }),
    z.strictObject({ kind: z.literal("restore_group"), group: Group }),
  ])
  .transform((edit): PageEdit => edit as PageEdit);

export const CreatePageRequestSchema = z.strictObject({
  expectedSourceVersion: Positive,
  capture: PageCaptureRefSchema,
  idempotencyKey: RetryKey,
});
export const EditPageRequestSchema = z.strictObject({
  expected: PageHeadSchema,
  edit: PageEditSchema,
  idempotencyKey: RetryKey,
});
export const PageRefreshDecisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({ regionId: Id, decision: z.literal("accept") }),
  z.strictObject({ regionId: Id, decision: z.literal("remove") }),
  z.strictObject({ regionId: Id, decision: z.literal("redraw"), box: Rect }),
]);
const Decisions = z
  .array(PageRefreshDecisionSchema)
  .max(500)
  .refine(
    (v) => new Set(v.map((d) => d.regionId)).size === v.length,
    "Each region needs at most one decision.",
  );
export const PreparePageRefreshSchema = z.strictObject({
  expectedSourceVersion: Positive,
  expected: PageHeadSchema,
  capture: PageCaptureRefSchema,
});
export type PreparePageRefresh = z.infer<typeof PreparePageRefreshSchema>;

// Attaching a verified capture is separate from preparing an actor's review.
export const SetPendingPageCaptureSchema = z.strictObject({
  expectedSourceVersion: Positive,
  expected: PageHeadSchema,
  capture: PageCaptureRefSchema,
});
export type SetPendingPageCapture = z.infer<typeof SetPendingPageCaptureSchema>;
export const DiscardPendingPageCaptureSchema = z.strictObject({
  expected: PageHeadSchema,
  captureId: Id,
});
export type DiscardPendingPageCapture = z.infer<
  typeof DiscardPendingPageCaptureSchema
>;
export const PendingPageCaptureSchema = z.strictObject({
  capture: PageCaptureRefSchema,
  capturedAt: z.iso.datetime(),
  baseHead: PageHeadSchema,
  sourceVersion: Positive,
});
export type PendingPageCapture = z.infer<typeof PendingPageCaptureSchema>;

export const RefreshPageRequestSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("save"),
    expectedSourceVersion: Positive,
    expected: PageHeadSchema,
    capture: PageCaptureRefSchema,
    reviewId: Id,
    confirmationDigest: Digest,
    decisions: Decisions,
    idempotencyKey: RetryKey,
  }),
  z.strictObject({ action: z.literal("cancel"), reviewId: Id }),
]);

// Full revision reads use the upstream canonical reader rather than a second hash implementation.
export const PageRevisionSchema = z.unknown().transform((value, ctx) => {
  try {
    return readPageRevision(value);
  } catch (error) {
    if (!(error instanceof PageRevisionError)) throw error;
    ctx.addIssue({ code: "custom", message: error.message });
    return z.NEVER;
  }
});
export const PageLibraryItemSchema = z
  .strictObject({
    kind: z.literal("page"),
    id: Id,
    projectId: Id,
    sourceId: Id,
    head: PageHeadSchema,
    revision: PageRevisionSchema,
    pendingCapture: PendingPageCaptureSchema.optional(),
  })
  .refine(
    (item) =>
      item.id === item.revision.pageId &&
      item.sourceId === item.revision.sourceId &&
      item.head.revision === item.revision.revision &&
      item.head.revisionHash === item.revision.revisionHash,
    "Page identity and head must agree with the revision.",
  )
  .refine(
    ({ pendingCapture, head, revision }) =>
      pendingCapture === undefined ||
      (pendingCapture.capture.captureId !== revision.capture.captureId &&
        (pendingCapture.baseHead.revision < head.revision ||
          (pendingCapture.baseHead.revision === head.revision &&
            pendingCapture.baseHead.revisionHash === head.revisionHash))),
    "Pending capture must differ from the current capture and name a valid base head.",
  );
export const PageRevisionQuerySchema = z.strictObject({
  revisionHash: Digest.optional(),
});
export const PageListQuerySchema = z.strictObject({
  sourceId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce
    .number()
    .int()
    .min(0)
    .max(Number.MAX_SAFE_INTEGER)
    .default(0),
});

export type CreatePageRequest = z.infer<typeof CreatePageRequestSchema>;
export type EditPageRequest = z.infer<typeof EditPageRequestSchema>;
export type RefreshPageRequest = z.infer<typeof RefreshPageRequestSchema>;
export type PageLibraryItem = z.infer<typeof PageLibraryItemSchema>;

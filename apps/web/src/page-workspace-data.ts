import { z } from "zod";
import {
  jsonWrite,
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

// A strict write receipt can omit confirmation metadata. Only the matching
// scoped source read may fill that gap; never replace the pinned revision or
// overwrite confirmation metadata already recorded for this immutable capture.
export function enrichDisplayedPageConfirmation(
  pinned: DisplayPage,
  current: DisplayPage | null,
): DisplayPage {
  const metadata = current?.captureMetadata;
  if (
    pinned.captureMetadata ||
    !current ||
    !metadata ||
    !sameDisplayedHead(pinned, current)
  )
    return pinned;
  const capture = pinned.revision.capture;
  const readCapture = current.revision.capture;
  if (
    metadata.captureId !== capture.captureId ||
    readCapture.captureId !== capture.captureId ||
    readCapture.rasterDigest !== capture.rasterDigest ||
    readCapture.width !== capture.width ||
    readCapture.height !== capture.height
  )
    return pinned;
  return { ...pinned, captureMetadata: metadata };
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

/** Retry only the same pinned Page, including an explicitly selected newer
 * head. Never switch identities, retry a refused read, or invent a revision. */
export function canRetryPageRaster(
  pinned: DisplayPage | null,
  target: DisplayPage | null,
  failed: boolean,
  refused: boolean,
): boolean {
  return (
    !!pinned &&
    !!target &&
    failed &&
    !refused &&
    (sameDisplayedHead(pinned, target) || hasNewerSavedPage(pinned, target))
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

// Strict, lossless subset of the server wire contract. Found outcomes require
// independent evidence and are deliberately unsupported by this browser slice.
const wireId = z
  .string()
  .regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u);
const reviewHead = z.strictObject({ revision: positive, revisionHash: digest });
const reviewCapture = z.strictObject({
  captureId: wireId,
  rasterDigest: digest,
  width: positive,
  height: positive,
});
const reviewBody = z.strictObject({
  baseHead: reviewHead,
  capture: reviewCapture,
  regions: z.array(
    z.strictObject({
      regionId: wireId,
      outcome: z.enum(["missing", "ambiguous"]),
    }),
  ),
});
export const OwnPageReviewSchema = z.strictObject({
  projectId: wireId,
  sourceId: wireId,
  pageId: wireId,
  reviewId: wireId,
  expectedSourceVersion: positive,
  review: reviewBody,
});
export type OwnPageReview = z.infer<typeof OwnPageReviewSchema>;
const reviewDecisionSchema = z.discriminatedUnion("decision", [
  z.strictObject({ regionId: wireId, decision: z.literal("remove") }),
  z.strictObject({
    regionId: wireId,
    decision: z.literal("redraw"),
    box: rect.strict(),
  }),
]);
export type ReviewDecision = z.infer<typeof reviewDecisionSchema>;

export function reviewMatchesPage(
  own: OwnPageReview,
  page: DisplayPage,
): boolean {
  const ids = page.revision.groups.flatMap((g) => g.regions.map((r) => r.id));
  const outcomes = new Set(own.review.regions.map((r) => r.regionId));
  return (
    own.projectId === page.projectId &&
    own.sourceId === page.sourceId &&
    own.pageId === page.id &&
    own.review.baseHead.revision === page.head.revision &&
    own.review.baseHead.revisionHash === page.head.revisionHash &&
    own.review.capture.captureId !== page.revision.capture.captureId &&
    outcomes.size === ids.length &&
    own.review.regions.length === ids.length &&
    ids.every((id) => outcomes.has(id))
  );
}

function refreshPath(projectId: string, pageId: string) {
  return (
    projectPath(projectId) + "/pages/" + encodeURIComponent(pageId) + "/refresh"
  );
}

const prepareReviewRequest = z.strictObject({
  expectedSourceVersion: positive,
  expected: reviewHead,
  capture: reviewCapture,
});
const preparedReviewReceipt = OwnPageReviewSchema.omit({
  projectId: true,
  sourceId: true,
  pageId: true,
}).strict();
const reviewScope = OwnPageReviewSchema.pick({
  projectId: true,
  sourceId: true,
  pageId: true,
});

export async function prepareOwnPageReview(
  request: ResearchRequest,
  page: DisplayPage,
  expectedSourceVersion: number,
  capture: z.infer<typeof reviewCapture>,
): Promise<OwnPageReview> {
  // Validate and snapshot the saved Page and exact wire command before transport.
  const saved = DisplayPageSchema.safeParse(page);
  const scope = reviewScope.safeParse({
    projectId: page.projectId,
    sourceId: page.sourceId,
    pageId: page.id,
  });
  const command = prepareReviewRequest.safeParse({
    expectedSourceVersion,
    expected: page.head,
    capture,
  });
  if (
    !saved.success ||
    !scope.success ||
    !command.success ||
    command.data.capture.captureId === saved.data.revision.capture.captureId
  ) {
    throw new ResearchScopeError(
      "Recapture needs a valid new capture and saved Page head.",
    );
  }

  const payload = await readResearch(
    request,
    refreshPath(scope.data.projectId, scope.data.pageId) + "/reviews",
    z.unknown(),
    jsonWrite("POST", command.data),
  );
  // POST returns a bare receipt, not the GET envelope. Scope comes from
  // the request context; do not invent or silently overwrite echoed IDs.
  const parsed = preparedReviewReceipt.safeParse(payload);
  if (!parsed.success)
    throw new ResearchScopeError("Invalid prepared recapture receipt.");

  const own: OwnPageReview = { ...scope.data, ...parsed.data };
  const expected = command.data.capture;
  const actual = own.review.capture;
  if (
    !reviewMatchesPage(own, saved.data) ||
    own.expectedSourceVersion !== command.data.expectedSourceVersion ||
    actual.captureId !== expected.captureId ||
    actual.rasterDigest !== expected.rasterDigest ||
    actual.width !== expected.width ||
    actual.height !== expected.height
  ) {
    throw new ResearchScopeError(
      "Prepared recapture receipt does not match the requested replacement.",
    );
  }
  return own;
}

export async function readOwnPageReview(
  request: ResearchRequest,
  page: DisplayPage,
  signal: AbortSignal,
) {
  const payload = await readResearch(
    request,
    refreshPath(page.projectId, page.id) + "/reviews",
    z.unknown(),
    { signal },
  );
  const result = OwnPageReviewSchema.nullable().safeParse(payload);
  if (!result.success || (result.data && !reviewMatchesPage(result.data, page)))
    throw new ResearchScopeError(
      "Recapture review does not match the saved Page or supported review contract.",
    );
  return result.data;
}

export function reviewRasterPath(own: OwnPageReview) {
  return (
    refreshPath(own.projectId, own.pageId) +
    "/reviews/" +
    encodeURIComponent(own.reviewId) +
    "/raster"
  );
}

export function matchesReviewRaster(
  own: OwnPageReview,
  width: number,
  height: number,
) {
  return (
    width === own.review.capture.width && height === own.review.capture.height
  );
}

export function validReviewBox(
  box: z.infer<typeof rect>,
  capture: { width: number; height: number },
): boolean {
  return (
    positive.safeParse(capture.width).success &&
    positive.safeParse(capture.height).success &&
    rect.strict().safeParse(box).success &&
    box.x <= capture.width - box.width &&
    box.y <= capture.height - box.height
  );
}

export function validReviewDecision(
  own: OwnPageReview,
  decision: ReviewDecision,
): boolean {
  const parsed = reviewDecisionSchema.safeParse(decision);
  return (
    parsed.success &&
    own.review.regions.some((r) => r.regionId === parsed.data.regionId) &&
    (parsed.data.decision === "remove" ||
      validReviewBox(parsed.data.box, own.review.capture))
  );
}

export function completeReviewDecisions(
  own: OwnPageReview,
  decisions: readonly ReviewDecision[],
): boolean {
  const parsed = z.array(reviewDecisionSchema).max(500).safeParse(decisions);
  if (!parsed.success) return false;
  const ids = new Set(own.review.regions.map((r) => r.regionId));
  return (
    ids.size === own.review.regions.length &&
    parsed.data.length === ids.size &&
    new Set(parsed.data.map((d) => d.regionId)).size === ids.size &&
    parsed.data.every(
      (d) =>
        ids.has(d.regionId) &&
        (d.decision === "remove" || validReviewBox(d.box, own.review.capture)),
    )
  );
}

// Mirrors the pinned upstream canonical JSON for this strictly parsed subset.
// Array order is preserved; only decision order is normalized.
function canonicalReviewJson(value: unknown): string {
  if (Array.isArray(value))
    return "[" + value.map(canonicalReviewJson).join(",") + "]";
  if (value !== null && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(obj)
        .filter((k) => obj[k] !== undefined)
        .sort()
        .map((k) => JSON.stringify(k) + ":" + canonicalReviewJson(obj[k]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value);
}

export async function reviewConfirmationDigest(
  review: OwnPageReview["review"],
  decisions: readonly ReviewDecision[],
) {
  const body = reviewBody.parse(review);
  const sorted = z
    .array(reviewDecisionSchema)
    .parse(decisions)
    .sort((a, b) => a.regionId.localeCompare(b.regionId));
  const bytes = new TextEncoder().encode(
    canonicalReviewJson({ review: body, decisions: sorted }),
  );
  const hash = new Uint8Array(
    await globalThis.crypto.subtle.digest("SHA-256", bytes),
  );
  return (
    "sha256:" +
    Array.from(hash, (n) => n.toString(16).padStart(2, "0")).join("")
  );
}

export async function saveOwnPageReview(
  request: ResearchRequest,
  page: DisplayPage,
  own: OwnPageReview,
  decisions: readonly ReviewDecision[],
  idempotencyKey: string,
) {
  const receipt = OwnPageReviewSchema.parse(own);
  if (
    !reviewMatchesPage(receipt, page) ||
    !completeReviewDecisions(receipt, decisions) ||
    idempotencyKey !== idempotencyKey.trim() ||
    !idempotencyKey.length ||
    idempotencyKey.length > 512 ||
    idempotencyKey.includes("\0")
  )
    throw new ResearchScopeError(
      "Recapture review or decisions are incomplete or no longer match the saved Page.",
    );
  // Freeze the normalized payload before awaiting Web Crypto. Identical retry
  // keys must accompany identical request bodies (including decision order).
  const frozen = z
    .array(reviewDecisionSchema)
    .parse(decisions)
    .sort((a, b) => a.regionId.localeCompare(b.regionId));
  const confirmationDigest = await reviewConfirmationDigest(
    receipt.review,
    frozen,
  );
  const payload = await readResearch(
    request,
    refreshPath(receipt.projectId, receipt.pageId),
    z.unknown(),
    jsonWrite("POST", {
      action: "save",
      expectedSourceVersion: receipt.expectedSourceVersion,
      expected: receipt.review.baseHead,
      capture: receipt.review.capture,
      reviewId: receipt.reviewId,
      confirmationDigest,
      decisions: frozen,
      idempotencyKey,
    }),
  );
  const parsed = DisplayPageSchema.safeParse(payload);
  if (!parsed.success)
    throw new ResearchScopeError("Invalid saved recapture receipt.");
  const result = parsed.data;
  const capture = result.revision.capture;
  const expected = receipt.review.capture;
  if (
    !sameDisplayedPage(page, result) ||
    result.head.revision !== receipt.review.baseHead.revision + 1 ||
    result.head.revisionHash === receipt.review.baseHead.revisionHash ||
    capture.captureId !== expected.captureId ||
    capture.rasterDigest !== expected.rasterDigest ||
    capture.width !== expected.width ||
    capture.height !== expected.height
  )
    throw new ResearchScopeError(
      "Saved recapture receipt does not match the requested replacement.",
    );
  return result;
}

export async function cancelOwnPageReview(
  request: ResearchRequest,
  page: DisplayPage,
  own: OwnPageReview,
) {
  const receipt = OwnPageReviewSchema.parse(own);
  if (!reviewMatchesPage(receipt, page))
    throw new ResearchScopeError(
      "Recapture review does not match the saved Page.",
    );
  return readResearch(
    request,
    refreshPath(receipt.projectId, receipt.pageId),
    z.strictObject({ cancelled: z.literal(true) }),
    jsonWrite("POST", { action: "cancel", reviewId: receipt.reviewId }),
  );
}

// Browser-safe subset of the existing Page edit contract. The server owns
// canonical revision hashing, authorization and the immutable history.
export type DrawnPageRegion = {
  id: string;
  kind: "box";
  shape: "box";
  box: z.infer<typeof rect>;
};

export type DisplayPageEdit =
  | { kind: "add_region"; groupId: string; region: DrawnPageRegion }
  | {
      kind: "add_group";
      groupId: string;
      name: string;
      region: DrawnPageRegion;
    }
  | {
      kind: "set_region_geometry";
      groupId: string;
      regionId: string;
      box: z.infer<typeof rect>;
    }
  | { kind: "rename_group"; groupId: string; name: string }
  | {
      kind: "move_region";
      groupId: string;
      regionId: string;
      toGroupId: string;
    }
  | {
      kind: "move_region";
      groupId: string;
      regionId: string;
      newGroup: { groupId: string; name: string };
    }
  | { kind: "remove_region"; groupId: string; regionId: string }
  | { kind: "remove_group"; groupId: string };

export function validPageGroupName(name: string): boolean {
  return (
    !!name.trim() && [...name].length <= 200 && !/[\0\p{Surrogate}]/u.test(name)
  );
}

export async function editDisplayedPage(
  request: ResearchRequest,
  active: DisplayPage,
  edit: DisplayPageEdit,
  idempotencyKey: string,
  signal: AbortSignal,
): Promise<DisplayPage> {
  signal.throwIfAborted();
  const groups = structuredClone(active.revision.groups);
  const group = groups.find((g) => g.id === edit.groupId);
  if (!group && edit.kind !== "add_group")
    throw new ResearchScopeError("Unknown Page group.");
  if (edit.kind === "add_group" || edit.kind === "add_region") {
    const ids = new Set(
      groups.flatMap((g) => [g.id, ...g.regions.map((r) => r.id)]),
    );
    if (
      !region.safeParse(edit.region).success ||
      edit.region.kind !== "box" ||
      !validReviewBox(edit.region.box, active.revision.capture) ||
      ids.has(edit.region.id)
    )
      throw new ResearchScopeError("Invalid new drawn box.");
    if (edit.kind === "add_group") {
      if (
        !validPageGroupName(edit.name) ||
        !id.safeParse(edit.groupId).success ||
        ids.has(edit.groupId) ||
        edit.groupId === edit.region.id
      )
        throw new ResearchScopeError("Invalid new Page group.");
      groups.push({
        id: edit.groupId,
        name: edit.name,
        regions: [structuredClone(edit.region)],
      });
    } else {
      group!.regions.push(structuredClone(edit.region));
    }
  } else if (edit.kind === "set_region_geometry") {
    const target = group!.regions.find((r) => r.id === edit.regionId);
    if (
      target?.kind !== "box" ||
      !validReviewBox(edit.box, active.revision.capture)
    )
      throw new ResearchScopeError("Invalid drawn box edit.");
    target.box = structuredClone(edit.box);
  } else if (edit.kind === "rename_group") {
    if (!validPageGroupName(edit.name))
      throw new Error("Enter a valid group name.");
    group!.name = edit.name;
  } else if (edit.kind === "remove_group") {
    groups.splice(groups.indexOf(group!), 1);
  } else {
    const index = group!.regions.findIndex((r) => r.id === edit.regionId);
    if (index < 0) throw new ResearchScopeError("Unknown Page region.");
    const [region] = group!.regions.splice(index, 1);
    if (edit.kind === "move_region") {
      if ("newGroup" in edit) {
        if (
          !validPageGroupName(edit.newGroup.name) ||
          groups.some(
            (g) =>
              g.id === edit.newGroup.groupId ||
              g.regions.some((r) => r.id === edit.newGroup.groupId),
          ) ||
          region!.id === edit.newGroup.groupId
        )
          throw new Error("Enter a valid new group name and identity.");
        groups.push({
          id: edit.newGroup.groupId,
          name: edit.newGroup.name,
          regions: [region!],
        });
      } else {
        const target = groups.find((g) => g.id === edit.toGroupId);
        if (!target || target === group)
          throw new ResearchScopeError("Unknown move destination.");
        target.regions.push(region!);
      }
    }
  }
  const receipt = await readResearch(
    request,
    projectPath(active.projectId) +
      "/pages/" +
      encodeURIComponent(active.id) +
      "/edits",
    DisplayPageSchema,
    {
      ...jsonWrite("POST", { expected: active.head, edit, idempotencyKey }),
      signal,
    },
  );
  signal.throwIfAborted();
  if (
    !sameDisplayedPage(active, receipt) ||
    receipt.head.revision !== active.head.revision + 1 ||
    receipt.head.revisionHash === active.head.revisionHash ||
    JSON.stringify(receipt.revision.capture) !==
      JSON.stringify(active.revision.capture) ||
    JSON.stringify(receipt.revision.groups) !== JSON.stringify(groups)
  )
    throw new ResearchScopeError(
      "Page edit receipt does not match the displayed Page and requested change.",
    );
  return active.captureMetadata
    ? { ...receipt, captureMetadata: active.captureMetadata }
    : receipt;
}

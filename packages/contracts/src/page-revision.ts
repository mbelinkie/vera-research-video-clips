/**
 * Immutable Page revisions, stable Spotlight group identities and pinned Timeline placements (#1031).
 *
 * Pure functions only: no storage, network, browser or Resolve. Research owns Page identity and
 * revisions; Timeline owns placements and their pins. See `PAGE-REVISIONS.md` beside this package.
 * Three records stay distinct: an immutable capture (referenced by id and raster digest, owned by
 * the capture service), a complete saved Page revision, and a Timeline placement pin.
 */
import { createHash } from "node:crypto";

export const PAGE_REVISION_SCHEMA = "vera.page-revision.v1" as const;
export const PAGE_PLACEMENT_PIN_SCHEMA = "vera.page-placement-pin.v1" as const;
/** One-box text regions pad the selection by this many capture pixels, kept inside the capture. */
export const ONE_BOX_PADDING = 10;

export interface PageRect { x: number; y: number; width: number; height: number }
export interface PageCaptureRef { captureId: string; rasterDigest: string; width: number; height: number }
export interface PageRegion {
  id: string;
  kind: "text" | "box";
  /** Active geometry: `lines` uses lineBoxes (text only); `box` uses `box`. Both are kept for text. */
  shape: "lines" | "box";
  box: PageRect;
  lineBoxes?: PageRect[];
  wordRange?: { start: number; end: number };
  /**
   * Present only when this revision carried the region over from an earlier revision. `evidenceId` is
   * the #41 author confirmation (`recordId`) whose rectangles became this region's line boxes.
   */
  remap?: { fromRevision: number; fromRegionId: string; outcome: "carried_over" | "remapped"; evidenceId: string };
}
export interface PageGroup { id: string; name: string; regions: PageRegion[] }
export interface PageRemoval { groupId: string; regionId?: string; reason: "author" | "missing_on_capture" }
export interface PageRevision {
  schema: typeof PAGE_REVISION_SCHEMA;
  pageId: string;
  /** Source identity shared with Quotes and source comments; never changes across revisions. */
  sourceId: string;
  revision: number;
  parentRevision: number | null;
  parentHash: string | null;
  capture: PageCaptureRef;
  /** Order of the array is the group order. */
  groups: PageGroup[];
  /** Explicit removals made by this revision (ids that were present in the parent). */
  removals: PageRemoval[];
  /** Ids of earlier-removed groups/regions that this revision explicitly brings back (Undo). */
  restores: string[];
  savedAt: string;
  revisionHash: string;
}
/** Append-only history. The last entry is the latest saved revision. */
export interface PageHistory { revisions: PageRevision[] }
export interface PageHead { revision: number; revisionHash: string }

export interface PagePlacementPin {
  schema: typeof PAGE_PLACEMENT_PIN_SCHEMA;
  placementId: string;
  pageId: string;
  revision: number;
  revisionHash: string;
  captureId: string;
  cuedGroupIds: string[];
  /** Starts at 1 and increases on every applied change, so an approval never matches a later state. */
  placementVersion: number;
}

export class PageRevisionError extends Error {
  constructor(readonly code: "invalid" | "unsupported_schema", message: string) { super(message); }
}

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const DIGEST = /^sha256:[0-9a-f]{64}$/u;
const MAX_REGIONS = 500;

const fail = (message: string): never => { throw new PageRevisionError("invalid", message); };
const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const isId = (v: unknown): v is string => typeof v === "string" && UUID.test(v);
const posInt = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const schemaLabel = (schema: unknown): string => typeof schema === "string" ? schema : typeof schema;

function withJsonDepth<T>(operation: () => T): T {
  try { return operation(); } catch (error) {
    if (error instanceof RangeError) return fail("JSON nesting exceeds the supported depth.");
    throw error;
  }
}

/** Public adapters translate a typed invalid-input error to their documented refusal. */
function invalidAs<T>(operation: () => T, refusal: T): T {
  try { return operation(); } catch (error) {
    if (error instanceof PageRevisionError) return refusal;
    throw error;
  }
}

function canonical(value: unknown): string {
  return withJsonDepth(() => canonicalValue(value));
}

function canonicalValue(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalValue).join(",")}]`;
  if (record(value)) {
    return `{${Object.keys(value).filter((k) => value[k] !== undefined).sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalValue(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Hash of every field except `revisionHash`, over key-sorted JSON. */
export function pageRevisionHash(revision: Omit<PageRevision, "revisionHash"> | PageRevision): string {
  const rest: Record<string, unknown> = { ...revision };
  delete rest.revisionHash;
  return `sha256:${createHash("sha256").update(canonical(rest), "utf8").digest("hex")}`;
}

function seal(revision: Omit<PageRevision, "revisionHash">): PageRevision {
  return { ...revision, revisionHash: pageRevisionHash(revision) };
}

const clone = <T>(value: T): T => withJsonDepth(() => structuredClone(value));

function sameCapture(a: PageCaptureRef, b: PageCaptureRef): boolean {
  return a.captureId === b.captureId && a.rasterDigest === b.rasterDigest && a.width === b.width && a.height === b.height;
}

/** Saved revisions are immutable at runtime: a Build read can never see changed pixels. */
function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}

/** Union of line boxes plus padding, clamped to the capture: the "One box" geometry. */
export function oneBoxFromLines(lineBoxes: readonly PageRect[], capture: Pick<PageCaptureRef, "width" | "height">): PageRect {
  // Keep the declared element type through the runtime array/record envelope check.
  const boxes = lineBoxes;
  if (!Array.isArray(lineBoxes) || lineBoxes.length === 0 || !lineBoxes.every(record) || !record(capture)) {
    return fail("A text region needs line boxes and capture dimensions.");
  }
  const x0 = Math.max(0, Math.min(...boxes.map((r) => r.x)) - ONE_BOX_PADDING);
  const y0 = Math.max(0, Math.min(...boxes.map((r) => r.y)) - ONE_BOX_PADDING);
  const x1 = Math.min(capture.width, Math.max(...boxes.map((r) => r.x + r.width)) + ONE_BOX_PADDING);
  const y1 = Math.min(capture.height, Math.max(...boxes.map((r) => r.y + r.height)) + ONE_BOX_PADDING);
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** The rectangles Spotlight should reveal for a region, honouring its chosen shape. */
export function activeRegionBoxes(region: PageRegion): PageRect[] {
  if (!record(region) || (region.lineBoxes && !Array.isArray(region.lineBoxes))) return fail("Invalid region geometry.");
  return region.shape === "lines" && region.lineBoxes ? region.lineBoxes.map((r) => ({ ...r })) : [{ ...region.box }];
}

// ---------------------------------------------------------------- validation

function readRect(value: unknown, capture: PageCaptureRef, what: string): PageRect {
  if (!record(value)) return fail(`${what} must be a rectangle.`);
  const { x, y, width, height } = value;
  if (![x, y, width, height].every((n) => typeof n === "number" && Number.isSafeInteger(n)) ||
      (x as number) < 0 || (y as number) < 0 || (width as number) < 1 || (height as number) < 1 ||
      (x as number) + (width as number) > capture.width || (y as number) + (height as number) > capture.height) {
    return fail(`${what} must be integer pixels inside the capture.`);
  }
  return { x: x as number, y: y as number, width: width as number, height: height as number };
}

function contains(outer: PageRect, inner: PageRect): boolean {
  return inner.x >= outer.x && inner.y >= outer.y &&
    inner.x + inner.width <= outer.x + outer.width && inner.y + inner.height <= outer.y + outer.height;
}

function readRegion(value: unknown, capture: PageCaptureRef): PageRegion {
  if (!record(value) || !isId(value.id) || (value.kind !== "text" && value.kind !== "box") ||
      (value.shape !== "lines" && value.shape !== "box")) return fail("A region needs an id, kind and shape.");
  const box = readRect(value.box, capture, "Region box");
  const region: PageRegion = { id: value.id, kind: value.kind, shape: value.shape, box };
  if (value.kind === "box") {
    if (value.shape !== "box" || value.lineBoxes !== undefined || value.wordRange !== undefined) {
      return fail("A drawn box region has one box and no line boxes or word range.");
    }
  } else {
    const lines = value.lineBoxes;
    if (!Array.isArray(lines) || lines.length < 1 || lines.length > 200) return fail("A text region keeps 1–200 line boxes.");
    region.lineBoxes = lines.map((r) => readRect(r, capture, "Line box"));
    const expectedBox = oneBoxFromLines(region.lineBoxes, capture);
    if (!region.lineBoxes.every((r) => contains(box, r)) || canonical(expectedBox) !== canonical(box)) {
      return fail("A text region's one box must be its line boxes plus 10 px padding, kept inside the capture.");
    }
    if (value.wordRange !== undefined) {
      const w = value.wordRange;
      if (!record(w) || !Number.isSafeInteger(w.start) || !Number.isSafeInteger(w.end) ||
          (w.start as number) < 0 || (w.end as number) < (w.start as number)) return fail("Invalid word range.");
      region.wordRange = { start: w.start as number, end: w.end as number };
    }
  }
  if (value.remap !== undefined) {
    const m = value.remap;
    if (!record(m) || !posInt(m.fromRevision) || !isId(m.fromRegionId) ||
        (m.outcome !== "carried_over" && m.outcome !== "remapped") ||
        !isId(m.evidenceId)) return fail("Invalid carried-over marker: it needs its #41 evidence id.");
    region.remap = { fromRevision: m.fromRevision, fromRegionId: m.fromRegionId, outcome: m.outcome, evidenceId: m.evidenceId };
  }
  return region;
}

/**
 * Validate one stored revision. An unknown `schema` is refused rather than guessed at, so a future
 * version never loads as this one. The stored hash must match the content. The result is deeply frozen.
 */
export function readPageRevision(value: unknown): PageRevision {
  if (!record(value)) return fail("A Page revision must be an object.");
  if (value.schema !== PAGE_REVISION_SCHEMA) {
    throw new PageRevisionError("unsupported_schema", `Unsupported Page revision schema: ${schemaLabel(value.schema)}.`);
  }
  const cap = value.capture;
  if (!isId(value.pageId) || !isId(value.sourceId) || !posInt(value.revision) || !record(cap) ||
      !isId(cap.captureId) || typeof cap.rasterDigest !== "string" || !DIGEST.test(cap.rasterDigest) ||
      !posInt(cap.width) || !posInt(cap.height) || typeof value.savedAt !== "string" ||
      !Number.isFinite(Date.parse(value.savedAt)) || !Array.isArray(value.groups) || !Array.isArray(value.removals) ||
      !Array.isArray(value.restores) || !value.restores.every(isId) || new Set(value.restores).size !== value.restores.length ||
      typeof value.revisionHash !== "string" || !DIGEST.test(value.revisionHash)) {
    return fail("A Page revision has missing or invalid fields.");
  }
  const parentOk = value.revision === 1
    ? value.parentRevision === null && value.parentHash === null
    : value.parentRevision === value.revision - 1 && typeof value.parentHash === "string" && DIGEST.test(value.parentHash);
  if (!parentOk) return fail("A revision's parent must be the previous revision (none for revision 1).");
  const capture: PageCaptureRef = { captureId: cap.captureId, rasterDigest: cap.rasterDigest,
    width: cap.width, height: cap.height };
  const seen = new Set<string>();
  let regionCount = 0;
  const groups = value.groups.map((g): PageGroup => {
    if (!record(g) || !isId(g.id) || typeof g.name !== "string" || !g.name.trim() || [...g.name].length > 200 ||
        /[\0\p{Surrogate}]/u.test(g.name) || !Array.isArray(g.regions) || seen.has(g.id)) return fail("Invalid group.");
    seen.add(g.id);
    const regions = g.regions.map((r) => {
      const region = readRegion(r, capture);
      if (seen.has(region.id)) fail("Group and region ids must be unique within a Page.");
      seen.add(region.id);
      return region;
    });
    regionCount += regions.length;
    return { id: g.id, name: g.name, regions };
  });
  if (regionCount > MAX_REGIONS) return fail("Too many regions.");
  const removals = value.removals.map((r): PageRemoval => {
    if (!record(r) || !isId(r.groupId) || (r.regionId !== undefined && !isId(r.regionId)) ||
        (r.reason !== "author" && r.reason !== "missing_on_capture")) return fail("Invalid removal.");
    if (r.regionId === undefined ? seen.has(r.groupId) : seen.has(r.regionId)) {
      return fail("A removal cannot name an id that is still present.");
    }
    return { groupId: r.groupId, ...(r.regionId === undefined ? {} : { regionId: r.regionId }), reason: r.reason };
  });
  if (!value.restores.every((id) => seen.has(id))) return fail("A restored id must be present in the revision.");
  const revision: PageRevision = { schema: PAGE_REVISION_SCHEMA, pageId: value.pageId, sourceId: value.sourceId,
    revision: value.revision, parentRevision: value.parentRevision as number | null,
    parentHash: value.parentHash as string | null, capture, groups, removals, restores: [...value.restores],
    savedAt: value.savedAt, revisionHash: value.revisionHash };
  if (pageRevisionHash(revision) !== value.revisionHash) return fail("The revision hash does not match its content.");
  return deepFreeze(revision);
}

interface IdInfo { kind: "group" | "region"; groupId: string }
function idMap(revision: PageRevision): Map<string, IdInfo> {
  const map = new Map<string, IdInfo>();
  for (const g of revision.groups) {
    map.set(g.id, { kind: "group", groupId: g.id });
    for (const r of g.regions) map.set(r.id, { kind: "region", groupId: g.id });
  }
  return map;
}

/**
 * Validate a whole history: contiguous, hash-chained, one raster per capture id, and stable ids.
 * An id leaves a revision only through a removal naming its exact parent group; a removed id can
 * never be reused except by a revision that lists it in `restores` as the same kind of thing.
 */
export function readPageHistory(value: unknown): PageHistory {
  if (!record(value) || !Array.isArray(value.revisions) || value.revisions.length === 0) return fail("A Page history needs revisions.");
  const revisions = value.revisions.map(readPageRevision);
  const captures = new Map<string, PageCaptureRef>();
  const everSeen = new Map<string, "group" | "region">();
  /** Remap markers (with the geometry they were reviewed with) each region has carried, by capture id and region id. */
  const markers = new Map<string, Set<string>>();
  revisions.forEach((rev, i) => {
    const prev = revisions[i - 1];
    if (rev.revision !== i + 1) fail("Revisions must be numbered 1..n without gaps.");
    const known = captures.get(rev.capture.captureId);
    if (known !== undefined && !sameCapture(known, rev.capture)) fail("A capture id cannot name two different rasters.");
    captures.set(rev.capture.captureId, rev.capture);
    const now = idMap(rev);
    const before = prev ? idMap(prev) : new Map<string, IdInfo>();
    if (prev) {
      if (rev.parentHash !== prev.revisionHash) fail("A revision's parent hash must match the previous revision.");
      if (rev.pageId !== prev.pageId || rev.sourceId !== prev.sourceId) fail("Page and source identity never change.");
    }
    for (const [id, info] of now) {
      if (before.has(id)) {
        if (before.get(id)!.kind !== info.kind) fail("An id cannot change between group and region.");
        continue;
      }
      const old = everSeen.get(id);
      if (old !== undefined) {
        // Not in the parent but seen before means it was removed: only an explicit same-kind restore brings it back.
        if (old !== info.kind || !rev.restores.includes(id)) {
          fail("A removed id can return only through an explicit restore of the same kind.");
        }
      } else if (rev.restores.includes(id)) fail("Only a previously removed id can be restored.");
    }
    const removedGroups = new Set(rev.removals.filter((r) => r.regionId === undefined).map((r) => r.groupId));
    for (const r of rev.removals) {
      const info = before.get(r.regionId ?? r.groupId);
      if (!info || now.has(r.regionId ?? r.groupId) ||
          (r.regionId === undefined ? info.kind !== "group" : info.kind !== "region" || info.groupId !== r.groupId)) {
        fail("A removal must name an id and exact parent group that the previous revision held.");
      }
    }
    for (const [id, info] of before) {
      if (now.has(id)) continue;
      const covered = info.kind === "group"
        ? removedGroups.has(id)
        : removedGroups.has(info.groupId) || rev.removals.some((r) => r.regionId === id && r.groupId === info.groupId);
      if (!covered) fail("A group or region may disappear only through an explicit removal.");
    }
    if (!rev.restores.every((id) => now.has(id) && !before.has(id))) fail("Only a previously removed id can be restored.");
    checkRemapMarkers(rev, prev, before, markers);
    for (const [id, info] of now) everSeen.set(id, info.kind);
    for (const id of before.keys()) if (!everSeen.has(id)) everSeen.set(id, before.get(id)!.kind);
  });
  return deepFreeze({ revisions });
}

/** A marker is bound to the exact geometry it was reviewed with, not just to the region id. */
const markerKey = (r: PageRegion): string => canonical({ remap: r.remap, lineBoxes: r.lineBoxes, wordRange: r.wordRange });

/**
 * A capture change is a reviewed refresh: it adds and restores nothing, and every text region on the
 * new capture carries a fresh marker from the parent revision (its old lines belong to the old raster).
 * On an unchanged capture a marker can only be one this region already carried on this capture with
 * the same line boxes and word range, so a caller can never attach carried-over provenance to new pixels.
 */
function checkRemapMarkers(rev: PageRevision, prev: PageRevision | undefined, before: Map<string, IdInfo>,
  markers: Map<string, Set<string>>): void {
  const regions = rev.groups.flatMap((g) => g.regions);
  const key = (id: string) => `${rev.capture.captureId} ${id}`;
  if (prev && prev.capture.captureId !== rev.capture.captureId) {
    if (rev.restores.length > 0 || [...idMap(rev).keys()].some((id) => !before.has(id))) {
      fail("A refresh revision cannot add or restore ids.");
    }
    const prevKinds = new Map(prev.groups.flatMap((g) => g.regions).map((r) => [r.id, r.kind]));
    for (const r of regions) {
      const fresh = r.kind === "text"
        ? r.remap?.fromRevision === prev.revision && r.remap.fromRegionId === r.id && prevKinds.get(r.id) === "text"
        : r.remap === undefined;
      if (!fresh) fail("Text geometry on a new capture needs a reviewed remap marker from the parent revision.");
    }
  } else {
    for (const r of regions) {
      if (r.remap !== undefined && !markers.get(key(r.id))?.has(markerKey(r))) {
        fail("A carried-over marker must come from a reviewed remap of this region on this capture.");
      }
    }
  }
  for (const r of regions) {
    if (r.remap === undefined) continue;
    const seen = markers.get(key(r.id)) ?? new Set<string>();
    seen.add(markerKey(r));
    markers.set(key(r.id), seen);
  }
}

export function pageHead(history: PageHistory): PageHead {
  const last = latest(history);
  return { revision: last.revision, revisionHash: last.revisionHash };
}

const latest = (history: PageHistory): PageRevision => {
  if (!record(history) || !Array.isArray(history.revisions) || !record(history.revisions.at(-1))) return fail("A Page history needs revisions.");
  return history.revisions[history.revisions.length - 1]!;
};

// ---------------------------------------------------------------- Research edits (autosave)

export function createPage(input: { pageId: string; sourceId: string; capture: PageCaptureRef; savedAt: string }): PageHistory {
  if (!record(input)) return fail("A Page needs input.");
  const first = seal({ schema: PAGE_REVISION_SCHEMA, pageId: input.pageId, sourceId: input.sourceId, revision: 1,
    parentRevision: null, parentHash: null, capture: clone(input.capture), groups: [], removals: [], restores: [],
    savedAt: input.savedAt });
  return readPageHistory({ revisions: [first] });
}

export type PageEdit =
  | { kind: "add_group"; groupId: string; name: string; region?: PageRegion }
  | { kind: "rename_group"; groupId: string; name: string }
  | { kind: "reorder_groups"; order: string[] }
  | { kind: "add_region"; groupId: string; region: PageRegion }
  | { kind: "set_region_shape"; groupId: string; regionId: string; shape: "lines" | "box" }
  /** Keeps the region id. Text regions give new line boxes (the one box is derived); drawn boxes give `box`. */
  | { kind: "set_region_geometry"; groupId: string; regionId: string; box?: PageRect; lineBoxes?: PageRect[]; wordRange?: { start: number; end: number } }
  /** Move to an existing group, or create `newGroup` and move into it, as one edit (one Undo step). */
  | { kind: "move_region"; groupId: string; regionId: string; toGroupId?: string; newGroup?: { groupId: string; name: string }; index?: number }
  | { kind: "remove_region"; groupId: string; regionId: string }
  | { kind: "remove_group"; groupId: string }
  /**
   * One-step Undo/redo: restore the ordered groups of a stored revision (named by number and hash) of the
   * same capture, bringing back removed ids. Geometry is never taken from the caller.
   */
  | { kind: "restore_revision"; revision: number; revisionHash: string }
  /** Cue repair: re-create a removed group under its original id with geometry on the current capture. */
  | { kind: "restore_group"; group: PageGroup };

export type PageSaveFailure = "stale_head" | "invalid_edit" | "unknown_target" | "cancelled" | "capture_conflict"
  | "capture_unchanged" | "review_changed" | "invalid_review" | "invalid_decision" | "unresolved_regions";
export type PageSaveResult =
  | { ok: true; history: PageHistory; revision: PageRevision }
  | { ok: false; reason: PageSaveFailure; history: PageHistory; unresolvedRegionIds?: string[] };

const refuse = (history: PageHistory, reason: PageSaveFailure, extra: { unresolvedRegionIds?: string[] } = {}): PageSaveResult =>
  ({ ok: false, reason, history, ...extra });

function appendRevision(history: PageHistory, base: PageRevision, change: Partial<Pick<PageRevision, "groups" | "removals" | "capture" | "restores">>,
  savedAt: string, onInvalid: PageSaveFailure = "invalid_edit"): PageSaveResult {
  const next = seal({ schema: PAGE_REVISION_SCHEMA, pageId: base.pageId, sourceId: base.sourceId, revision: base.revision + 1,
    parentRevision: base.revision, parentHash: base.revisionHash, capture: change.capture ?? clone(base.capture),
    groups: change.groups ?? clone(base.groups), removals: change.removals ?? [], restores: change.restores ?? [], savedAt });
  try {
    const nextHistory = readPageHistory({ revisions: [...history.revisions, next] });
    return { ok: true, history: nextHistory, revision: latest(nextHistory) };
  } catch (error) {
    if (error instanceof PageRevisionError) return refuse(history, onInvalid);
    throw error;
  }
}

/** Ids newly present in `after` that appeared in some earlier revision (an explicit restore). */
function restoredIds(history: PageHistory, base: PageRevision, after: Map<string, IdInfo>): string[] {
  const before = idMap(base);
  const everSeen = new Set(history.revisions.flatMap((r) => [...idMap(r).keys()]));
  return [...after.keys()].filter((id) => !before.has(id) && everSeen.has(id));
}

/**
 * One committed Research edit saves one complete revision. `expected` is the head the editor saw;
 * if Research moved on, nothing is written (the previous history is returned unchanged).
 */
export function applyPageEdit(history: PageHistory, expected: PageHead, edit: PageEdit, savedAt: string): PageSaveResult {
  const base = latest(history);
  if (!record(expected) || !record(edit)) return refuse(history, record(expected) ? "invalid_edit" : "stale_head");
  if (expected.revision !== base.revision || expected.revisionHash !== base.revisionHash) return refuse(history, "stale_head");
  const groups = clone(base.groups);
  const removals: PageRemoval[] = [];
  let restores: string[] = [];
  const group = "groupId" in edit ? groups.find((g) => g.id === edit.groupId) : undefined;
  switch (edit.kind) {
    case "add_group":
      groups.push({ id: edit.groupId, name: edit.name, regions: edit.region ? [clone(edit.region)] : [] });
      break;
    case "rename_group":
      if (!group) return refuse(history, "unknown_target");
      group.name = edit.name;
      break;
    case "reorder_groups": {
      const byId = new Map(groups.map((g) => [g.id, g]));
      if (!Array.isArray(edit.order)) return refuse(history, "invalid_edit");
      if (edit.order.length !== groups.length || new Set(edit.order).size !== groups.length || !edit.order.every((id) => byId.has(id))) {
        return refuse(history, "invalid_edit");
      }
      groups.splice(0, groups.length, ...edit.order.map((id) => byId.get(id)!));
      break;
    }
    case "add_region":
      if (!group) return refuse(history, "unknown_target");
      group.regions.push(clone(edit.region));
      break;
    case "set_region_shape": {
      const region = group?.regions.find((r) => r.id === edit.regionId);
      if (!region) return refuse(history, "unknown_target");
      if (region.kind === "box" && edit.shape !== "box") return refuse(history, "invalid_edit");
      region.shape = edit.shape;
      break;
    }
    case "set_region_geometry": {
      const region = group?.regions.find((r) => r.id === edit.regionId);
      if (!region) return refuse(history, "unknown_target");
      const before = markerKey(region);
      if (region.kind === "box") {
        if (!edit.box || edit.lineBoxes || edit.wordRange) return refuse(history, "invalid_edit");
        region.box = clone(edit.box);
      } else {
        if (!edit.lineBoxes || edit.box) return refuse(history, "invalid_edit");
        region.lineBoxes = clone(edit.lineBoxes);
        try { region.box = oneBoxFromLines(edit.lineBoxes, base.capture); } catch { return refuse(history, "invalid_edit"); }
        if (edit.wordRange) region.wordRange = { ...edit.wordRange }; else delete region.wordRange;
      }
      if (markerKey(region) !== before) delete region.remap;
      break;
    }
    case "move_region": {
      const index = group?.regions.findIndex((r) => r.id === edit.regionId) ?? -1;
      if ((edit.toGroupId === undefined) === (edit.newGroup === undefined)) return refuse(history, "invalid_edit");
      if (edit.newGroup) groups.push({ id: edit.newGroup.groupId, name: edit.newGroup.name, regions: [] });
      const target = groups.find((g) => g.id === (edit.toGroupId ?? edit.newGroup!.groupId));
      if (!group || index < 0 || !target) return refuse(history, "unknown_target");
      const [region] = group.regions.splice(index, 1);
      const at = edit.index ?? target.regions.length;
      if (!Number.isSafeInteger(at) || at < 0 || at > target.regions.length) return refuse(history, "invalid_edit");
      target.regions.splice(at, 0, region!);
      break;
    }
    case "remove_region": {
      const index = group?.regions.findIndex((r) => r.id === edit.regionId) ?? -1;
      if (!group || index < 0) return refuse(history, "unknown_target");
      group.regions.splice(index, 1);
      removals.push({ groupId: group.id, regionId: edit.regionId, reason: "author" });
      break;
    }
    case "remove_group":
      if (!group) return refuse(history, "unknown_target");
      groups.splice(groups.indexOf(group), 1);
      removals.push({ groupId: group.id, reason: "author" });
      break;
    case "restore_revision": {
      if (!posInt(edit.revision)) return refuse(history, "unknown_target");
      const source = history.revisions[edit.revision - 1];
      if (!source || source.revisionHash !== edit.revisionHash) return refuse(history, "unknown_target");
      if (!sameCapture(source.capture, base.capture)) return refuse(history, "invalid_edit");
      const snapshot = clone(source.groups);
      const after = idMap({ ...base, groups: snapshot });
      for (const [id, info] of idMap(base)) {
        if (after.has(id)) continue;
        if (info.kind === "group") removals.push({ groupId: id, reason: "author" });
        else if (after.has(info.groupId)) removals.push({ groupId: info.groupId, regionId: id, reason: "author" });
      }
      restores = restoredIds(history, base, after);
      groups.splice(0, groups.length, ...snapshot);
      break;
    }
    case "restore_group": {
      if (!record(edit.group)) return refuse(history, "invalid_edit");
      const current = idMap(base);
      const tombstoned = !current.has(edit.group.id) && history.revisions.some((r) => idMap(r).has(edit.group.id));
      // Cue repair draws new geometry: carried-over provenance only ever comes from a reviewed refresh.
      if (!tombstoned || !Array.isArray(edit.group.regions) || edit.group.regions.some((r) => r?.remap !== undefined)) {
        return refuse(history, "invalid_edit");
      }
      const after = idMap({ ...base, groups: [...groups, clone(edit.group)] });
      restores = restoredIds(history, base, after);
      groups.push(clone(edit.group));
      break;
    }
    default:
      // An unknown edit kind (e.g. a typo in stored JSON) must never save a no-op revision as success.
      return refuse(history, "invalid_edit");
  }
  return appendRevision(history, base, { groups, removals, restores }, savedAt);
}

// ---------------------------------------------------------------- reviewed refresh

/**
 * The fields of a #41 author confirmation (`Confirmation` in `packages/spotlight-evidence`) that a Page
 * refresh relies on. The record is passed through unchanged; `pageLinesFromSpotlightConfirmation` is
 * the only reader. Conformance: `test/fixtures/page-revision/spotlight-confirmations.json` holds real
 * confirmations produced by that service.
 */
export interface SpotlightConfirmation {
  recordId: string;
  recordType: "author_confirmation";
  source: "ocr_proposal" | "manual_geometry";
  raster: { captureRevisionId: string; rasterDigest: string; width: number; height: number };
  geometry: readonly ({ id: string; granularity: "word" | "line" } & PageRect)[] | PageRect;
  /** `sha256:` of #41's key-sorted JSON of `geometry` plus a newline. */
  geometryDigest: string;
  /** Non-null when the author accepted a #41 remap (`decideRemap` → `accept_remap`). */
  remapDecisionId: string | null;
}

function spotlightDigest(value: unknown): string {
  // #41's canonical form: keys sorted with localeCompare, then a trailing newline.
  const canon = (v: unknown): string => Array.isArray(v) ? `[${v.map(canon).join(",")}]`
    : record(v) ? `{${Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, c]) => `${JSON.stringify(k)}:${canon(c)}`).join(",")}}`
      : JSON.stringify(v);
  return withJsonDepth(() => `sha256:${createHash("sha256").update(`${canon(value)}\n`, "utf8").digest("hex")}`);
}

/**
 * Adapter from a #41 author confirmation to Page line boxes. It accepts only an OCR confirmation of
 * the exact raster (capture id, digest and size), whose rectangles are one granularity, integer and
 * inside the capture, and whose geometry digest matches them. Anything else is `undefined`, never a throw.
 */
export function pageLinesFromSpotlightConfirmation(value: unknown, capture: PageCaptureRef):
  { evidenceId: string; lineBoxes: PageRect[] } | undefined {
  if (!record(value) || value.recordType !== "author_confirmation" || value.source !== "ocr_proposal" || !isId(value.recordId)) return undefined;
  if (!record(capture)) return undefined;
  const raster = value.raster;
  if (!record(raster) || raster.captureRevisionId !== capture.captureId || raster.rasterDigest !== capture.rasterDigest ||
      raster.width !== capture.width || raster.height !== capture.height) return undefined;
  const geometry = value.geometry;
  if (!Array.isArray(geometry) || geometry.length < 1 || geometry.length > 200) return undefined;
  const granularity = record(geometry[0]) ? geometry[0].granularity : undefined;
  if (granularity !== "line" && granularity !== "word") return undefined;
  const lineBoxes: PageRect[] = [];
  for (const g of geometry) {
    if (!record(g) || typeof g.id !== "string" || g.granularity !== granularity) return undefined;
    try { lineBoxes.push(readRect(g, capture, "Confirmed rectangle")); } catch { return undefined; }
  }
  const evidenceId = value.recordId;
  return invalidAs(() => {
    if (value.geometryDigest !== spotlightDigest(geometry)) return undefined;
    return { evidenceId, lineBoxes };
  }, undefined);
}

/**
 * How a saved region fared on the new capture. Only text regions can be found, and only through a #41
 * author confirmation on the new raster (its rectangles become the line boxes; a `remapped` outcome
 * needs one made by accepting a remap). A drawn box has no evidence on a new capture, so it is always
 * `missing` and needs a decision.
 */
export type RegionOutcome =
  | { regionId: string; outcome: "carried_over" | "remapped"; confirmation: SpotlightConfirmation; wordRange?: { start: number; end: number } }
  | { regionId: string; outcome: "missing" | "ambiguous" };
type FoundOutcome = Extract<RegionOutcome, { outcome: "carried_over" | "remapped" }>;
const isFound = (o: RegionOutcome): o is FoundOutcome => o.outcome === "carried_over" || o.outcome === "remapped";
/** What the review pane showed: a new capture and how every saved region fared on it. */
export interface RefreshReview { baseHead: PageHead; capture: PageCaptureRef; regions: RegionOutcome[] }
/** `accept` takes a found text region's new line geometry; every region needs exactly one decision. */
export type RefreshDecision =
  | { regionId: string; decision: "accept" }
  | { regionId: string; decision: "remove" }
  | { regionId: string; decision: "redraw"; box: PageRect };
export interface RefreshCommit {
  action: "save" | "cancel";
  /** Head the author confirmed against. */
  expected: PageHead;
  /** The exact capture reference the author confirmed. */
  capture: PageCaptureRef;
  /** `refreshConfirmationDigest(review, decisions)` of what the author saw and decided. */
  confirmationDigest: string;
  decisions: RefreshDecision[];
}

/**
 * Research-owned correspondence and immutable #41 records, obtained independently of the review.
 * Bound to the exact Page head; the serialized author review is not a source of trust.
 */
export interface TrustedRefreshEvidence {
  pageId: string;
  baseHead: PageHead;
  oldConfirmationByRegion: Readonly<Record<string, string>>;
  confirmations: readonly SpotlightConfirmation[];
  proposals: readonly { recordType: "remap_proposal"; recordId: string; oldConfirmationId: string;
    newRaster: SpotlightConfirmation["raster"] }[];
  decisions: readonly { recordType: "remap_decision"; recordId: string; remapProposalId: string;
    decision: "accept_remap" | "keep_old" | "redraw"; newConfirmationId: string | null }[];
}

function matchesTrustedRemap(evidence: TrustedRefreshEvidence | undefined, base: PageRevision,
  outcome: FoundOutcome, capture: PageCaptureRef): boolean {
  const typedEvidence = evidence;
  if (!record(evidence) || evidence.pageId !== base.pageId || !record(evidence.baseHead) ||
      evidence.baseHead.revision !== base.revision || evidence.baseHead.revisionHash !== base.revisionHash ||
      !record(evidence.oldConfirmationByRegion) || !Array.isArray(evidence.proposals) || !Array.isArray(evidence.decisions)) return false;
  // Only the independently loaded confirmation can establish non-remap carry-over.
  if (outcome.outcome === "carried_over" && outcome.confirmation.remapDecisionId === null) return true;
  const oldId = evidence.oldConfirmationByRegion[outcome.regionId];
  const decisionId = outcome.confirmation.remapDecisionId;
  if (!isId(oldId) || !isId(decisionId)) return false;
  const decisions = typedEvidence!.decisions.filter((d) => record(d) && d.recordId === decisionId);
  const decision = decisions[0];
  if (decisions.length !== 1 || !decision || decision.recordType !== "remap_decision" ||
      decision.decision !== "accept_remap" || decision.newConfirmationId !== outcome.confirmation.recordId) return false;
  const proposals = typedEvidence!.proposals.filter((p) => record(p) && p.recordId === decision.remapProposalId);
  const proposal = proposals[0];
  return proposals.length === 1 && !!proposal && proposal.recordType === "remap_proposal" &&
    proposal.oldConfirmationId === oldId && record(proposal.newRaster) &&
    proposal.newRaster.captureRevisionId === capture.captureId && proposal.newRaster.rasterDigest === capture.rasterDigest &&
    proposal.newRaster.width === capture.width && proposal.newRaster.height === capture.height;
}

function checkTrustedRemaps(history: PageHistory, base: PageRevision, review: RefreshReview,
  evidence: TrustedRefreshEvidence | undefined): PageSaveResult | undefined {
  for (const o of review.regions) {
    if (isFound(o) && !matchesTrustedRemap(evidence, base, o, review.capture)) return refuse(history, "invalid_review");
  }
  return undefined;
}

/** Digest binding the whole reviewed outcome set (with its capture and base head) to the decisions. */
export function refreshConfirmationDigest(review: RefreshReview, decisions: readonly RefreshDecision[]): string {
  // Array.isArray narrows readonly arrays to any[]; sort the original typed reference.
  const typedDecisions = decisions;
  if (!Array.isArray(decisions) || !decisions.every((d) => record(d) && typeof d.regionId === "string")) return fail("Invalid refresh decisions.");
  const sorted = [...typedDecisions].sort((a, b) => a.regionId.localeCompare(b.regionId));
  return `sha256:${createHash("sha256").update(canonical({ review, decisions: sorted }), "utf8").digest("hex")}`;
}


/**
 * Commit a reviewed refresh atomically: new capture reference, new geometry and version land in one
 * revision or not at all. Cancel, a moved head, a conflicting capture, a changed review, an undecided
 * region or a decision not allowed for the region's kind and outcome all return the previous history.
 * Remap never auto-confirms: every region needs an explicit accept, remove or redraw.
 */
export function commitRefresh(history: PageHistory, review: RefreshReview, commit: RefreshCommit, savedAt: string,
  evidence?: TrustedRefreshEvidence): PageSaveResult {
  const base = latest(history);
  if (!record(commit) || (commit.action !== "cancel" && (!record(review) ||
      !record(commit.expected) || !record(review.baseHead) || !record(review.capture) || !record(commit.capture)))) {
    return refuse(history, "invalid_review");
  }
  if (commit.action === "cancel") return refuse(history, "cancelled");
  if (commit.action !== "save") return refuse(history, "invalid_decision");
  if (!Array.isArray(review.regions) || !review.regions.every(record)) return refuse(history, "invalid_review");
  if (!Array.isArray(commit.decisions) || !commit.decisions.every(record)) return refuse(history, "invalid_decision");
  if (commit.expected.revision !== base.revision || commit.expected.revisionHash !== base.revisionHash ||
      review.baseHead.revision !== base.revision || review.baseHead.revisionHash !== base.revisionHash) {
    return refuse(history, "stale_head");
  }
  if (!history.revisions.every((r) => record(r) && record(r.capture))) return refuse(history, "invalid_review");
  const prior = history.revisions.find((r) => r.capture.captureId === review.capture.captureId)?.capture;
  if (!sameCapture(commit.capture, review.capture) || (prior !== undefined && !sameCapture(prior, review.capture))) {
    return refuse(history, "capture_conflict");
  }
  if (review.capture.captureId === base.capture.captureId) return refuse(history, "capture_unchanged");
  const digestRefusal = invalidAs(() => {
    if (commit.confirmationDigest !== refreshConfirmationDigest(review, commit.decisions)) return refuse(history, "review_changed");
    return undefined;
  }, refuse(history, "invalid_review"));
  if (digestRefusal) return digestRefusal;

  const savedRegions = base.groups.flatMap((g) => g.regions);
  const outcomes = new Map(review.regions.map((o) => [o.regionId, o]));
  if (outcomes.size !== review.regions.length || outcomes.size !== savedRegions.length ||
      !savedRegions.every((r) => outcomes.has(r.id))) return refuse(history, "invalid_review");
  // Every found outcome's geometry comes only from its #41 confirmation, validated before any use.
  const confirmed = new Map<string, { evidenceId: string; lineBoxes: PageRect[] }>();
  for (const o of review.regions) {
    if (!isFound(o)) {
      if ((o.outcome !== "missing" && o.outcome !== "ambiguous") || "confirmation" in o || "lineBoxes" in o || "wordRange" in o) {
        return refuse(history, "invalid_review");
      }
      continue;
    }
    const lines = pageLinesFromSpotlightConfirmation(o.confirmation, review.capture);
    const w: unknown = o.wordRange;
    const badWords = w !== undefined && (!record(w) || !Number.isSafeInteger(w.start) || !Number.isSafeInteger(w.end) ||
      (w.start as number) < 0 || (w.end as number) < (w.start as number));
    if (!lines || badWords || "lineBoxes" in o || (o.outcome === "remapped" && typeof o.confirmation.remapDecisionId !== "string")) {
      return refuse(history, "invalid_review");
    }
  }
  if (savedRegions.some((r) => {
    const o = outcomes.get(r.id)!;
    return (o.outcome === "carried_over" || o.outcome === "remapped") && r.kind === "box";
  })) return refuse(history, "invalid_review");
  const decisions = new Map(commit.decisions.map((d) => [d.regionId, d]));
  if (decisions.size !== commit.decisions.length || commit.decisions.some((d) => !outcomes.has(d.regionId))) {
    return refuse(history, "invalid_decision");
  }
  const unresolved = savedRegions.filter((r) => !decisions.has(r.id)).map((r) => r.id);
  if (unresolved.length > 0) return refuse(history, "unresolved_regions", { unresolvedRegionIds: unresolved });
  // The only place decisions are validated: accept needs a found region, redraw needs a box, and any
  // other value (e.g. #41's `keep_old`) is refused, so nothing is ever deleted except by `remove`.
  if (commit.decisions.some((d) => !(d.decision === "accept" ? isFound(outcomes.get(d.regionId)!)
    : d.decision === "redraw" ? record(d.box) : d.decision === "remove"))) {
    return refuse(history, "invalid_decision");
  }

  // Resolve the independently stored records only after validating the reviewed envelope.
  // The review digest proves what the author saw, not that the evidence is authentic.
  const trustedRegions: RegionOutcome[] = [];
  for (const o of review.regions) {
    if (!isFound(o)) continue;
    const confirmations = evidence?.confirmations;
    const matches = Array.isArray(confirmations)
      ? (evidence?.confirmations ?? []).filter((c) => record(c) && c.recordId === o.confirmation.recordId) : [];
    if (matches.length !== 1) return refuse(history, "invalid_review");
    const trusted = matches[0]!;
    if (trusted.remapDecisionId !== o.confirmation.remapDecisionId) return refuse(history, "invalid_review");
    if (trusted.geometryDigest !== o.confirmation.geometryDigest) return refuse(history, "invalid_review");
    const trustedLines = pageLinesFromSpotlightConfirmation(trusted, review.capture);
    if (!trustedLines) return refuse(history, "invalid_review");
    confirmed.set(o.regionId, trustedLines);
    trustedRegions.push({ ...o, confirmation: trusted });
  }
  const remapRefusal = checkTrustedRemaps(history, base, { ...review, regions: trustedRegions }, evidence);
  if (remapRefusal) return remapRefusal;

  const removals: PageRemoval[] = [];
  try {
    const groups: PageGroup[] = [];
    for (const g of base.groups) {
      const regions: PageRegion[] = [];
      for (const r of g.regions) {
        const o = outcomes.get(r.id)!;
        const d = decisions.get(r.id)!;
        if (d.decision === "accept") {
          const lines = confirmed.get(r.id);
          if (!isFound(o) || !lines) throw new Error("unreachable: decisions and outcomes are validated above");
          const next: PageRegion = { ...clone(r), lineBoxes: lines.lineBoxes, box: oneBoxFromLines(lines.lineBoxes, review.capture),
            remap: { fromRevision: base.revision, fromRegionId: r.id, outcome: o.outcome, evidenceId: lines.evidenceId } };
          // Old word offsets and line pixels belong to the previous capture: replace or clear.
          if (o.wordRange) next.wordRange = { ...o.wordRange }; else delete next.wordRange;
          regions.push(next);
        } else if (d.decision === "redraw") {
          // A redrawn region is a manual box with the same stable id, no longer tied to words.
          regions.push({ id: r.id, kind: "box", shape: "box", box: { ...d.box } });
        } else if (d.decision === "remove") {
          removals.push({ groupId: g.id, regionId: r.id,
            reason: o.outcome === "missing" || o.outcome === "ambiguous" ? "missing_on_capture" : "author" });
        } else {
          throw new Error("unreachable: decisions are validated above");
        }
      }
      // A group leaves only by an explicit group removal, never because refresh emptied it: its id
      // stays so a placement cueing it can still adopt this revision.
      groups.push({ id: g.id, name: g.name, regions });
    }
    return appendRevision(history, base, { groups, removals, capture: clone(review.capture) }, savedAt, "invalid_review");
  } catch (error) {
    if (error instanceof PageRevisionError) return refuse(history, "invalid_review");
    throw error;
  }
}

// ---------------------------------------------------------------- Timeline placement pins

/** The pinned revision (a frozen snapshot), or undefined if the page, number or hash do not match. */
export function resolvePinnedRevision(history: PageHistory, pin: PagePlacementPin): PageRevision | undefined {
  if (!record(history) || !Array.isArray(history.revisions) || !record(pin) || !posInt(pin.revision)) return undefined;
  const rev = history.revisions[pin.revision - 1];
  return rev && rev.pageId === pin.pageId && rev.revisionHash === pin.revisionHash &&
    rev.capture.captureId === pin.captureId && Array.isArray(pin.cuedGroupIds) &&
    pin.cuedGroupIds.every((id) => rev.groups.some((g) => g.id === id)) ? rev : undefined;
}

/** A new placement pins the latest revision. Cued groups must exist in it. */
export function pinNewPlacement(history: PageHistory, input: { placementId: string; cuedGroupIds?: string[] }): PagePlacementPin {
  const rev = latest(history);
  if (!record(input) || (input.cuedGroupIds != null && !Array.isArray(input.cuedGroupIds))) return fail("A placement needs input and an array of cues.");
  const cued = input.cuedGroupIds ?? [];
  if (!isId(input.placementId) || new Set(cued).size !== cued.length || !cued.every((id) => rev.groups.some((g) => g.id === id))) {
    return fail("A new placement can cue only distinct groups present in the latest revision.");
  }
  return { schema: PAGE_PLACEMENT_PIN_SCHEMA, placementId: input.placementId, pageId: rev.pageId,
    revision: rev.revision, revisionHash: rev.revisionHash, captureId: rev.capture.captureId, cuedGroupIds: [...cued], placementVersion: 1 };
}

export interface ExplicitApply {
  kind: "explicit_apply";
  /** Must name exactly the placement being changed. */
  placementId: string;
  /**
   * The pin the author saw, including its `placementVersion` and ordered cues: an approval for an old
   * state cannot apply after a cue change or after moving away and back to the same revision.
   */
  expectedPin: { revision: number; revisionHash: string; placementVersion: number; cuedGroupIds: readonly string[] };
  toRevision: number;
  authorized: boolean;
  /** Required when the target revision belongs to a different capture: the exact pair reviewed. */
  comparison?: { fromCaptureId: string; toCaptureId: string } | undefined;
}
export type ApplyFailure = "not_authorized" | "placement_mismatch" | "stale_pin" | "unknown_revision" | "pinned_revision_missing"
  | "already_pinned" | "comparison_required" | "cued_group_missing";
export type ApplyResult = { ok: true; pin: PagePlacementPin } | { ok: false; reason: ApplyFailure; missingGroupIds?: string[] };

/**
 * Change one existing placement. Nothing else changes a pin: saving revisions, refreshing or adding
 * new placements never touches existing pins, so untouched placements and old Builds keep theirs.
 */
export function applyRevisionToPlacement(history: PageHistory, pin: PagePlacementPin, apply: ExplicitApply): ApplyResult {
  if (!record(apply) || !record(pin) || !record(apply.expectedPin) || !posInt(apply.toRevision)) {
    return { ok: false, reason: !record(apply) || !record(pin) ? "not_authorized" :
      !record(apply.expectedPin) ? "stale_pin" : "unknown_revision" };
  }
  if (apply.kind !== "explicit_apply" || apply.authorized !== true) return { ok: false, reason: "not_authorized" };
  if (apply.placementId !== pin.placementId) return { ok: false, reason: "placement_mismatch" };
  const current = resolvePinnedRevision(history, pin);
  if (!current) return { ok: false, reason: "pinned_revision_missing" };
  if (apply.expectedPin.revision !== pin.revision || apply.expectedPin.revisionHash !== pin.revisionHash ||
      apply.expectedPin.placementVersion !== pin.placementVersion) {
    return { ok: false, reason: "stale_pin" };
  }
  if (!Array.isArray(apply.expectedPin.cuedGroupIds) || apply.expectedPin.cuedGroupIds.length !== pin.cuedGroupIds.length ||
      !pin.cuedGroupIds.every((id, i) => id === apply.expectedPin.cuedGroupIds[i])) return { ok: false, reason: "stale_pin" };
  const target = history.revisions[apply.toRevision - 1];
  if (!target) return { ok: false, reason: "unknown_revision" };
  if (target.revision === pin.revision) return { ok: false, reason: "already_pinned" };
  if (target.capture.captureId !== current.capture.captureId &&
      (apply.comparison?.fromCaptureId !== current.capture.captureId || apply.comparison.toCaptureId !== target.capture.captureId)) {
    return { ok: false, reason: "comparison_required" };
  }
  const missingGroupIds = pin.cuedGroupIds.filter((id) => !target.groups.some((g) => g.id === id));
  if (missingGroupIds.length > 0) return { ok: false, reason: "cued_group_missing", missingGroupIds };
  if (!posInt(pin.placementVersion) || pin.placementVersion >= Number.MAX_SAFE_INTEGER) return { ok: false, reason: "stale_pin" };
  if (new Set(pin.cuedGroupIds).size !== pin.cuedGroupIds.length) return { ok: false, reason: "stale_pin" };
  return { ok: true, pin: { ...pin, revision: target.revision, revisionHash: target.revisionHash,
    captureId: target.capture.captureId, cuedGroupIds: [...pin.cuedGroupIds], placementVersion: pin.placementVersion + 1 } };
}

export function readPagePlacementPin(value: unknown): PagePlacementPin {
  if (!record(value)) return fail("A placement pin must be an object.");
  if (value.schema !== PAGE_PLACEMENT_PIN_SCHEMA) {
    throw new PageRevisionError("unsupported_schema", `Unsupported placement pin schema: ${schemaLabel(value.schema)}.`);
  }
  if (!isId(value.placementId) || !isId(value.pageId) || !posInt(value.revision) || typeof value.revisionHash !== "string" ||
      !DIGEST.test(value.revisionHash) || !isId(value.captureId) || !Array.isArray(value.cuedGroupIds) ||
      !value.cuedGroupIds.every(isId) || new Set(value.cuedGroupIds).size !== value.cuedGroupIds.length ||
      !posInt(value.placementVersion)) {
    return fail("A placement pin has missing or invalid fields.");
  }
  return { schema: PAGE_PLACEMENT_PIN_SCHEMA, placementId: value.placementId, pageId: value.pageId, revision: value.revision,
    revisionHash: value.revisionHash, captureId: value.captureId, cuedGroupIds: [...value.cuedGroupIds], placementVersion: value.placementVersion };
}

export type StoredPlacementPage =
  | { kind: "legacy"; placement: unknown }
  | { kind: "pinned"; pin: PagePlacementPin };

/**
 * Old placements carry no `pagePin`. They load unchanged as `legacy` (the same object, never
 * rewritten or migrated here). A present pin must be valid and name `placementId`, the id of the
 * placement that contains it (so a pin copied from another placement never resolves that one's
 * revision); an unknown pin schema is refused.
 */
export function classifyStoredPlacement(placement: unknown, placementId: string): StoredPlacementPage {
  if (!record(placement) || placement.pagePin === undefined) return { kind: "legacy", placement };
  const pin = readPagePlacementPin(placement.pagePin);
  if (pin.placementId !== placementId) return fail("A stored Page pin belongs to placement " + pin.placementId + ", not this one.");
  return { kind: "pinned", pin };
}

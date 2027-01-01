import { z } from "zod";
import {
  ApiErrorSchema,
  CatalogRevisionSchema,
  DeleteQuoteRequestSchema,
  LibraryEntrySchema,
  LibraryItemSchema,
  LibraryImportOriginSchema,
  SetItemHiddenReceiptSchema,
  libraryPageSize,
  LibrarySeenResponseSchema,
  LibrarySourceSchema,
  SourceSnapshotRowSchema,
  ItemSnapshotRowSchema,
  ItemCountSchema,
  SourceCountsSchema,
  sourceKeywordPageAgrees,
  SourceKeywordHitsDeltaSchema,
  type SourceKeywordHitsPage,
  SourceKeywordHitsQuerySchema,
  type SourceKeywordHitsQuery,
  type SourceLoggedCounts,
  type LibraryEntry,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import { apiFetch, isDesktopRuntime } from "./api-client.ts";
import {
  cloudFetch,
  openingBodyFailure,
  requireCurrentResponse,
} from "./browser-api.ts";
import { verifyHiddenReceipt } from "./source-action-guards.ts";

export type ResearchAuth = Parameters<typeof cloudFetch>[2];
export type ResearchRequest = (
  path: string,
  init?: RequestInit,
  target?: "cloud" | "local",
) => Promise<Response>;

export function researchRequest(auth: ResearchAuth): ResearchRequest {
  return (path, init = {}, target = "cloud") => {
    if (isDesktopRuntime()) return apiFetch(target, path, init);
    const prefix = target === "cloud" ? "/cloud-api" : "/local-agent";
    return cloudFetch(prefix + path, init, auth);
  };
}

export function researchCloudFetch(
  path: string,
  init: RequestInit,
  auth: ResearchAuth,
) {
  if (!isDesktopRuntime()) return cloudFetch(path, init, auth);
  return apiFetch("cloud", path.replace(/^\/cloud-api(?=\/api\/)/u, ""), init);
}

export function jsonWrite(
  method: "POST" | "PATCH" | "PUT" | "DELETE",
  body: unknown,
): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export class ResearchRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

function retryAfterMs(header: string | null) {
  if (!header) return undefined;
  const wait = /^\d+$/u.test(header)
    ? Number(header) * 1000
    : Date.parse(header) - Date.now();
  return Number.isFinite(wait) && wait > 0
    ? Math.min(wait, 2_147_483_647)
    : undefined;
}

export class ResearchScopeError extends Error {}

export async function readResearch<T>(
  request: ResearchRequest,
  path: string,
  schema: z.ZodType<T>,
  init?: RequestInit,
  target?: "cloud" | "local",
): Promise<T> {
  // The desktop bridge or a mocked transport may not honor cancellation.
  // Guard reads at the boundary without changing write receipt semantics.
  const read = !init?.method || init.method.toUpperCase() === "GET";
  if (read) init?.signal?.throwIfAborted();
  const response = await request(path, init, target);
  if (read) init?.signal?.throwIfAborted();
  requireCurrentResponse(response);
  const payload: unknown = await response.json().catch((error: unknown) => {
    if (response.ok && init?.signal) openingBodyFailure(init.signal, error);
    return undefined;
  });
  requireCurrentResponse(response);
  if (read) init?.signal?.throwIfAborted();
  if (!response.ok) {
    const error = ApiErrorSchema.safeParse(payload);
    throw new ResearchRequestError(
      response.status,
      error.success
        ? error.data.error.message
        : "Research could not complete this request.",
      error.success ? error.data.error.code : undefined,
      retryAfterMs(response.headers.get("retry-after")),
    );
  }
  return schema.parse(payload);
}

/** Preserve the bare source contract while exposing the transaction's disposition. */
export async function createResearchSource(
  request: ResearchRequest,
  path: string,
  init: RequestInit,
  target?: "cloud" | "local",
) {
  let status = 0;
  const source = await readResearch(
    async (...args) => {
      const response = await request(...args);
      status = response.status;
      return response;
    },
    path,
    LibrarySourceSchema,
    init,
    target,
  );
  if (status !== 200 && status !== 201)
    throw new Error("Unexpected source save status.");
  return { source, reused: status === 200 };
}

export const researchPageSize = libraryPageSize;

/** The Library lists saved Pages; the server leaves them out unless asked. */
export const includePages: [string, string] = ["includePages", "true"];

export function projectPath(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}`;
}

/** Resolve only the selected copy, never an arbitrary origin supplied by the caller.
 * Callers must discard the reader on request/admission or selection change. */
export async function readImportOrigin(
  request: ResearchRequest,
  projectId: string,
  item: LibraryItem,
  signal: AbortSignal,
) {
  const provenance = item.importProvenance;
  if (item.projectId !== projectId || !provenance)
    throw new ResearchScopeError("No imported item in this project.");
  const origin = await readResearch(
    request,
    `${projectPath(projectId)}/items/${encodeURIComponent(item.id)}/import-origin`,
    LibraryImportOriginSchema,
    { signal },
  );
  if (
    origin.projectId !== projectId ||
    origin.itemId !== item.id ||
    origin.originProjectId !== provenance.originProjectId ||
    origin.originItemId !== provenance.originItemId ||
    origin.originVersion !== provenance.originVersion
  )
    throw new ResearchScopeError(
      "Import origin did not match this Library item.",
    );
  return origin;
}

/** One write per Library visit; do not poll or retry an ambiguous receipt. */
export function markLibrarySeen(request: ResearchRequest, projectId: string) {
  return readResearch(
    request,
    `${projectPath(projectId)}/library/seen`,
    LibrarySeenResponseSchema,
    { method: "POST" },
  );
}

export function verifySource(
  source: LibrarySource,
  projectId: string,
  id?: string,
) {
  if (source.projectId !== projectId || (id && source.id !== id))
    throw new ResearchScopeError(
      "Source does not belong to the selected project or workspace.",
    );
  return source;
}

export function verifyItem<T extends LibraryEntry>(
  item: T,
  projectId: string,
  sourceId?: string,
) {
  if (item.projectId !== projectId || (sourceId && item.sourceId !== sourceId))
    throw new ResearchScopeError(
      "Item does not belong to the selected project or source.",
    );
  return item;
}

export async function listSources(
  request: ResearchRequest,
  projectId: string,
  query: URLSearchParams,
  signal: AbortSignal,
) {
  const rows = await readResearch(
    request,
    `${projectPath(projectId)}/sources?${query}`,
    LibrarySourceSchema.array(),
    { signal },
  );
  return rows.map((row) => verifySource(row, projectId));
}

function verifySnapshot<T extends { id: string; projectId: string }>(
  rows: T[],
  projectId: string,
) {
  const ids = new Set<string>();
  for (const row of rows) {
    if (row.projectId !== projectId || ids.has(row.id))
      throw new ResearchScopeError("Invalid project catalog snapshot.");
    ids.add(row.id);
  }
  return rows;
}

/** A display-page reader is owned by one request, project and exact query.
 * The server always returns current order and metadata; only identical row
 * bodies may be omitted. Refusals clear the cache; aborted reads never install it. */
export function keywordPageReader(
  request: ResearchRequest,
  projectId: string,
  query: SourceKeywordHitsQuery,
) {
  const expected = SourceKeywordHitsQuerySchema.parse(query);
  type Row = SourceKeywordHitsPage["rows"][number];
  let cache = new Map<string, { revision: string; row: Row }>();
  return async (signal: AbortSignal) => {
    signal.throwIfAborted();
    try {
      const response = await readResearch(
        request,
        `${projectPath(projectId)}/sources/keyword-hits`,
        SourceKeywordHitsDeltaSchema,
        {
          ...jsonWrite("POST", {
            ...expected,
            known: [...cache.values()].map(({ revision }) => revision),
          }),
          signal,
        },
      );
      signal.throwIfAborted();
      if (
        response.projectId !== projectId ||
        JSON.stringify(response.query) !== JSON.stringify(expected)
      )
        throw new ResearchScopeError(
          "Sources keyword response does not match the current view.",
        );
      const next = new Map<string, { revision: string; row: Row }>();
      const rows = response.rows.map(({ id, revision, row }) => {
        const prior = cache.get(id);
        const body =
          row ?? (prior?.revision === revision ? prior.row : undefined);
        if (!body || body.source.id !== id || next.has(id))
          throw new ResearchScopeError("Invalid Sources keyword row revision.");
        next.set(id, { revision, row: body });
        return body;
      });
      // Every row was checked as it arrived. Checking them all again would
      // slow the first list.
      const page: SourceKeywordHitsPage = { ...response, rows };
      if (!sourceKeywordPageAgrees(page))
        throw new ResearchScopeError("Invalid Sources keyword response.");
      const verified = {
        ...page,
        rows: page.rows.map(({ source, hits }) => ({
          source: withLoggedCounts(verifySource(source, projectId)),
          hits,
        })),
      };
      cache = next;
      return verified;
    } catch (error) {
      if (!signal.aborted) cache.clear();
      if (error instanceof z.ZodError)
        throw new ResearchScopeError("Invalid Sources keyword response.");
      throw error;
    }
  };
}

export async function readSourceSnapshot(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  return verifySnapshot(
    await readResearch(
      request,
      `${projectPath(projectId)}/sources/snapshot`,
      SourceSnapshotRowSchema.array(),
      { signal },
    ),
    projectId,
  );
}

export async function readItemSnapshot(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
  filter = new URLSearchParams(),
) {
  const query = new URLSearchParams(filter);
  query.set(...includePages);
  const rows = verifySnapshot(
    await readResearch(
      request,
      `${projectPath(projectId)}/items/snapshot?${query}`,
      ItemSnapshotRowSchema.array(),
      { signal },
    ),
    projectId,
  );
  const sourceId = filter.get("sourceId");
  if (sourceId && rows.some((row) => row.sourceId !== sourceId))
    throw new ResearchScopeError("Invalid source catalog snapshot.");
  return rows;
}

/** One cache per enabled reader and query. The server returns the current page
 * in order and sends a body only for a revision this reader doesn't have. */
function catalogChanges<T extends { id: string; projectId: string }>(
  request: ResearchRequest,
  projectId: string,
  path: string,
  query: URLSearchParams,
  schema: z.ZodType<T>,
  verify: (row: T) => T,
) {
  let cached = new Map<string, { revision: string; row: T }>();
  const change = z.strictObject({
    id: z.uuid(),
    projectId: z.uuid(),
    revision: CatalogRevisionSchema,
    row: schema.optional(),
  });
  return async (signal: AbortSignal): Promise<T[]> => {
    const params = new URLSearchParams(query);
    params.set("known", "");
    const endpoint = `${projectPath(projectId)}${path}`;
    // Keep the encoded URL within the desktop bridge's existing path limit.
    // A very long search can leave fewer slots for saved revisions.
    const slots = Math.floor(
      (2048 - endpoint.length - params.toString().length) / 33,
    );
    params.set(
      "known",
      [...cached.values()]
        .slice(0, Math.max(0, slots))
        .map(({ revision }) => revision)
        .join("."),
    );
    try {
      const response = await readResearch(
        request,
        `${endpoint}?${params}`,
        z.union([change.array(), schema.array(), schema]),
        { signal },
      );
      // Existing desktop fixtures and browser mocks can return bare rows.
      if (!Array.isArray(response)) return [verify(response)];
      const next = new Map<string, { revision: string; row: T }>();
      const rows = verifySnapshot<T | z.output<typeof change>>(
        response,
        projectId,
      ).map((entry) => {
        if (!("revision" in entry)) return verify(entry);
        const { id, revision, row: body } = change.parse(entry);
        const existing = cached.get(id);
        const row =
          body ??
          (existing && existing.revision === revision
            ? existing.row
            : undefined);
        if (!row || row.id !== id)
          throw new ResearchScopeError("Invalid catalog row revision.");
        const verified = verify(row);
        next.set(id, { revision, row: verified });
        return verified;
      });
      cached = next;
      return rows;
    } catch (error) {
      if (!signal.aborted) cached.clear();
      throw error;
    }
  };
}

export function catalogPageReader(
  request: ResearchRequest,
  projectId: string,
  filterKey: string,
  sources: boolean,
): (signal: AbortSignal) => Promise<CountedSource[] | LibraryEntry[]> {
  const query = new URLSearchParams(filterKey);
  if (sources) {
    query.set("includeLoggedCounts", "true");
    const read = catalogChanges(
      request,
      projectId,
      "/sources",
      query,
      LibrarySourceSchema,
      (source) => verifySource(source, projectId),
    );
    return async (signal) => (await read(signal)).map(withLoggedCounts);
  }
  query.set(...includePages);
  return catalogChanges(
    request,
    projectId,
    "/items",
    query,
    LibraryEntrySchema,
    (item) => verifyItem(item, projectId),
  );
}

/** A contradictory fresh count must not send the current page backwards. */
export function lastMatchingLibraryPage(
  requestedPage: number,
  matched: number,
): number | undefined {
  const last = Math.max(0, Math.ceil(matched / researchPageSize) - 1);
  return requestedPage > last ? last : undefined;
}

/** Keep the ordinary reader's revision cache and offset. Only an empty
 * nonfirst Library page needs a fresh, identically filtered identity snapshot. */
export function catalogPageWithRecoveryReader(
  request: ResearchRequest,
  projectId: string,
  filterKey: string,
  sources: boolean,
  currentRecoveryScope: () => object | undefined,
  requestedPage: number,
) {
  const read = catalogPageReader(request, projectId, filterKey, sources);
  const matchQuery = new URLSearchParams(filterKey);
  matchQuery.delete("limit");
  matchQuery.delete("offset");
  return async (
    signal: AbortSignal,
  ): Promise<{
    rows: CountedSource[] | LibraryEntry[];
    recoveryPage?: number;
    recoveryScope?: object;
  }> => {
    const recoveryScope = currentRecoveryScope();
    const rows = await read(signal);
    signal.throwIfAborted();
    if (
      sources ||
      !recoveryScope ||
      currentRecoveryScope() !== recoveryScope ||
      requestedPage === 0 ||
      rows.length
    )
      return { rows };
    const matching = await readItemSnapshot(
      request,
      projectId,
      signal,
      matchQuery,
    );
    signal.throwIfAborted();
    const recoveryPage = lastMatchingLibraryPage(
      requestedPage,
      matching.length,
    );
    return recoveryPage === undefined ||
      currentRecoveryScope() !== recoveryScope
      ? { rows }
      : { rows, recoveryPage, recoveryScope };
  };
}

export function catalogDetailReader(
  request: ResearchRequest,
  projectId: string,
  id: string,
) {
  const read = catalogChanges(
    request,
    projectId,
    `/items/${encodeURIComponent(id)}`,
    new URLSearchParams([includePages]),
    LibraryEntrySchema,
    (item) => {
      if (item.id !== id)
        throw new ResearchScopeError(
          "Item does not belong to the selected record.",
        );
      return verifyItem(item, projectId);
    },
  );
  return async (signal: AbortSignal) => {
    const [item] = await read(signal);
    if (!item)
      throw new ResearchScopeError(
        "Item does not belong to the selected record.",
      );
    return item;
  };
}

/** Sources list rows must carry the requested server aggregate, including []. */
export type CountedSource = LibrarySource & {
  loggedCounts: SourceLoggedCounts;
};

export function withLoggedCounts(row: LibrarySource): CountedSource {
  if (row.loggedCounts === undefined)
    throw new Error("Logged counts were missing from the Sources response.");
  return { ...row, loggedCounts: row.loggedCounts };
}

export function readItemCount(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  return readResearch(
    request,
    `${projectPath(projectId)}/item-count?${new URLSearchParams([includePages])}`,
    ItemCountSchema,
    { signal },
  );
}

export function readSourceCounts(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  return readResearch(
    request,
    `${projectPath(projectId)}/source-counts`,
    SourceCountsSchema,
    { signal },
  );
}

export async function listItems(
  request: ResearchRequest,
  projectId: string,
  query: URLSearchParams,
  signal: AbortSignal,
) {
  const rows = await readResearch(
    request,
    `${projectPath(projectId)}/items?${query}`,
    LibraryItemSchema.array(),
    { signal },
  );
  return rows.map((row) =>
    verifyItem(row, projectId, query.get("sourceId") ?? undefined),
  );
}

/** Every logged item in the project, read a page at a time. */
export async function listAllItems(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
  /** Narrows the list, as `kind` and `sourceId` do. */
  filter: Record<string, string> = {},
) {
  const items = new Map<string, LibraryItem>();
  for (let offset = 0; offset <= 100_000; offset += 100) {
    const page = await listItems(
      request,
      projectId,
      new URLSearchParams({ ...filter, limit: "100", offset: String(offset) }),
      signal,
    );
    signal.throwIfAborted();
    for (const item of page) {
      const previous = items.get(item.id);
      if (!previous || previous.version < item.version)
        items.set(item.id, item);
    }
    if (page.length < 100) return [...items.values()];
  }
  throw new Error("Research item pagination exceeded its supported bound.");
}

/** Hide a source from the Sources list for the whole project, or show it. */
export async function setSourceHidden(
  request: ResearchRequest,
  source: { id: string; projectId: string; version: number },
  hidden: boolean,
  signal: AbortSignal,
) {
  const saved = await readResearch(
    request,
    `${projectPath(source.projectId)}/sources/${source.id}`,
    LibrarySourceSchema,
    {
      ...jsonWrite("PATCH", { expectedVersion: source.version, hidden }),
      signal,
    },
  );
  return verifyHiddenReceipt(
    verifySource(saved, source.projectId, source.id),
    hidden,
  );
}

/** Why the server kept an item: hiding it still works (#1058). */
const keptReasons: Record<string, (noun: string) => string> = {
  library_item_in_use: (noun) =>
    `A script uses this ${noun}, so it can’t be deleted.`,
  library_item_exported: (noun) =>
    `This ${noun} has been exported, so its record is kept and it can’t be deleted.`,
  library_item_use_unknown: (noun) =>
    `VERA couldn’t check whether a script uses this ${noun}, so it wasn’t deleted.`,
};
export function keptItemReason(caught: unknown, noun: string) {
  return caught instanceof ResearchRequestError && caught.code
    ? keptReasons[caught.code]?.(noun)
    : undefined;
}

/** Delete one logged item, at the exact version the user confirmed. */
export async function deleteLibraryItem(
  request: ResearchRequest,
  item: LibraryItem,
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  let status = 0;
  await readResearch(
    async (...args) => {
      const response = await request(...args);
      status = response.status;
      return response;
    },
    `${projectPath(item.projectId)}/items/${encodeURIComponent(item.id)}`,
    z.undefined(),
    {
      ...jsonWrite(
        "DELETE",
        DeleteQuoteRequestSchema.parse({ expectedVersion: item.version }),
      ),
      signal,
    },
  );
  if (status !== 204) throw new Error("Unexpected item deletion status.");
}

/** Hide an item from the default Library view for the whole project, or show it. */
export async function setItemHidden(
  request: ResearchRequest,
  item: { id: string; projectId: string },
  hidden: boolean,
  undoHideId?: string,
) {
  const saved = await readResearch(
    request,
    `${projectPath(item.projectId)}/items/${item.id}/hidden`,
    SetItemHiddenReceiptSchema,
    jsonWrite("PUT", { hidden, includeHideReceipt: true, undoHideId }),
  );
  const savedItem = verifyItem(saved.item, item.projectId);
  if (savedItem.id !== item.id)
    throw new ResearchScopeError(
      "Library item did not match the visibility request.",
    );
  return { item: savedItem, hideId: saved.hideId };
}

export async function getResearchSource(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  signal: AbortSignal,
) {
  const source = await readResearch(
    request,
    `${projectPath(projectId)}/sources/${sourceId}`,
    LibrarySourceSchema,
    { signal },
  );
  return verifySource(source, projectId, sourceId);
}

export const CaptureReceiptSchema = z.object({
  captureId: z.uuid(),
  notes: z.string().optional(),
  itemId: z.uuid().optional(),
  sourceId: z.uuid(),
  assets: z.array(
    z.object({
      role: z.enum(["top", "passage"]),
      revisionId: z.uuid(),
      width: z.number().positive(),
      height: z.number().positive(),
      normalizedRectangles: z.array(
        z.object({
          x: z.number().min(0).max(1),
          y: z.number().min(0).max(1),
          width: z.number().min(0).max(1),
          height: z.number().min(0).max(1),
        }),
      ),
    }),
  ),
});

/** Resolve only the selected quote receipt or the latest top-picture receipt.
 * The generic capture-history list is never needed to open a saved picture. */
export async function readSavedSourcePicture(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  pictureItemId: string | undefined,
  signal: AbortSignal,
) {
  const base = projectPath(projectId);
  if (pictureItemId) {
    try {
      const passage = await readResearch(
        request,
        `${base}/items/${pictureItemId}/extension-capture`,
        CaptureReceiptSchema,
        { signal },
      );
      if (passage.itemId !== pictureItemId || passage.sourceId !== sourceId)
        throw new ResearchScopeError("Picture does not belong to this quote.");
      if (passage.assets.some((asset) => asset.role === "passage"))
        return passage;
    } catch (caught) {
      if (!(caught instanceof ResearchRequestError) || caught.status !== 404)
        throw caught;
    }
  }
  if (signal.aborted) return undefined;
  const [top] = await readResearch(
    request,
    `${base}/sources/${sourceId}/extension-captures?role=top`,
    CaptureReceiptSchema.array().max(1),
    { signal },
  );
  if (
    top &&
    (top.sourceId !== sourceId ||
      !top.assets.some((asset) => asset.role === "top"))
  )
    throw new ResearchScopeError("Picture does not belong to this source.");
  return top;
}

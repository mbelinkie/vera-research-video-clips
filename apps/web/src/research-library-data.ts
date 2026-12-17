import { z } from "zod";
import {
  ApiErrorSchema,
  LibraryItemSchema,
  LibrarySourceSchema,
  SourceSnapshotRowSchema,
  ItemSnapshotRowSchema,
  ItemCountSchema,
  SourceCountsSchema,
  type SourceLoggedCounts,
  type LibraryItem,
  type LibrarySource,
} from "@research-video/contracts";
import { apiFetch, isDesktopRuntime } from "./api-client.ts";
import { cloudFetch } from "./browser-api.ts";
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
  method: "POST" | "PATCH" | "PUT",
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
  ) {
    super(message);
  }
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
  const payload: unknown = await response.json().catch(() => undefined);
  if (read) init?.signal?.throwIfAborted();
  if (!response.ok) {
    const error = ApiErrorSchema.safeParse(payload);
    throw new ResearchRequestError(
      response.status,
      error.success
        ? error.data.error.message
        : "Research could not complete this request.",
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

export const researchPageSize = 30;

export function projectPath(projectId: string) {
  return `/api/projects/${encodeURIComponent(projectId)}`;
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

export function verifyItem(
  item: LibraryItem,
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

/** Complete identity read for arrivals, including hidden records. No counts or
 * mutable recent-sort order: the server's default source order is by ID. */
export async function listAllSources(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  const rows = new Map<string, LibrarySource>();
  for (let offset = 0; offset <= 100_000; offset += 100) {
    const page = await listSources(
      request,
      projectId,
      new URLSearchParams({ limit: "100", offset: String(offset) }),
      signal,
    );
    signal.throwIfAborted();
    for (const row of page) {
      const prior = rows.get(row.id);
      if (!prior || prior.version < row.version) rows.set(row.id, row);
    }
    if (page.length < 100) return [...rows.values()];
  }
  throw new Error("Research source pagination exceeded its supported bound.");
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
  const rows = verifySnapshot(
    await readResearch(
      request,
      `${projectPath(projectId)}/items/snapshot${filter.size ? `?${filter}` : ""}`,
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

/** Sources list rows must carry the requested server aggregate, including []. */
export type CountedSource = LibrarySource & {
  loggedCounts: SourceLoggedCounts;
};

export async function listCountedSources(
  request: ResearchRequest,
  projectId: string,
  query: URLSearchParams,
  signal: AbortSignal,
): Promise<CountedSource[]> {
  const params = new URLSearchParams(query);
  params.set("includeLoggedCounts", "true");
  const rows = await listSources(request, projectId, params, signal);
  return rows.map((row) => {
    if (row.loggedCounts === undefined)
      throw new Error("Logged counts were missing from the Sources response.");
    return { ...row, loggedCounts: row.loggedCounts };
  });
}

export function readItemCount(
  request: ResearchRequest,
  projectId: string,
  signal: AbortSignal,
) {
  return readResearch(
    request,
    `${projectPath(projectId)}/item-count`,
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

/** Hide an item from the default Library view for the whole project, or show it. */
export async function setItemHidden(
  request: ResearchRequest,
  item: { id: string; projectId: string },
  hidden: boolean,
  undoHiddenAt?: string,
) {
  const saved = await readResearch(
    request,
    `${projectPath(item.projectId)}/items/${item.id}/hidden`,
    LibraryItemSchema,
    jsonWrite("PUT", { hidden, ...(undoHiddenAt ? { undoHiddenAt } : {}) }),
  );
  return verifyItem(saved, item.projectId);
}

export async function getResearchItem(
  request: ResearchRequest,
  projectId: string,
  itemId: string,
  signal: AbortSignal,
) {
  const item = verifyItem(
    await readResearch(
      request,
      `${projectPath(projectId)}/items/${encodeURIComponent(itemId)}`,
      LibraryItemSchema,
      { signal },
    ),
    projectId,
  );
  if (item.id !== itemId)
    throw new ResearchScopeError(
      "Item does not belong to the selected record.",
    );
  return item;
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

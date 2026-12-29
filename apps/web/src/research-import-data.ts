import {
  DialogImportSearchPageSchema,
  DialogImportSearchQuerySchema,
  DialogImportReceiptSchema,
  DialogImportStatusSchema,
  DialogImportRequestSchema,
  canonicalDialogSelection,
  type DialogImportSearchPage,
  type DialogImportSearchQuery,
  type DialogImportReceipt,
  type DialogImportRequest,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  ResearchRequestError,
  type ResearchRequest,
} from "./research-library-data.ts";

export type ImportRow = DialogImportSearchPage["results"][number];
export type ImportProject = DialogImportSearchPage["projects"][number];
export type ImportScope = {
  request: ResearchRequest;
  targetProjectId: string;
  actorId: string;
};
export const importKey = (origin: string, item: string) =>
  JSON.stringify([origin.toLowerCase(), item.toLowerCase()]);
export const rowKey = (row: ImportRow) =>
  importKey(row.project.id, row.item.id);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const writable = (role: ImportProject["role"]) => role !== "viewer";
export const eligible = (row: ImportRow, role: ImportProject["role"]) =>
  writable(role) &&
  writable(row.project.role) &&
  row.copyStatus !== "already" &&
  row.canImport;

export async function searchImport(
  scope: ImportScope,
  query: Partial<DialogImportSearchQuery>,
  signal: AbortSignal,
) {
  const parsed = DialogImportSearchQuerySchema.parse(query);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(parsed))
    if (value !== undefined) params.set(key, String(value));
  const page = await readResearch(
    scope.request,
    projectPath(scope.targetProjectId) + "/library/import-search?" + params,
    DialogImportSearchPageSchema,
    { signal, cache: "no-store" },
  );
  const projects = new Map(page.projects.map((p) => [p.id, p]));
  if (
    !same(page.targetProjectId, scope.targetProjectId) ||
    projects.size !== page.projects.length ||
    page.projects.some((p) => same(p.id, scope.targetProjectId)) ||
    page.results.some((r) => {
      const p = projects.get(r.project.id);
      return (
        !p ||
        p.role !== r.project.role ||
        p.name !== r.project.name ||
        r.item.projectId !== p.id ||
        r.source.projectId !== p.id ||
        r.item.sourceId !== r.source.id ||
        r.item.hidden ||
        r.source.hidden ||
        r.item.importProvenance ||
        (parsed.originProjectId && !same(p.id, parsed.originProjectId)) ||
        (parsed.kind && r.item.kind !== parsed.kind) ||
        (parsed.logger && !same(r.item.createdBy, parsed.logger)) ||
        (r.canImport && !eligible(r, page.targetRole))
      );
    })
  )
    throw new ResearchScopeError("Unexpected import search scope.");
  return page;
}

export function freezeImport(
  items: DialogImportRequest["items"],
  operationId: string,
): DialogImportRequest {
  const canonical = canonicalDialogSelection(items);
  if (!canonical.ok || items.length > 500)
    throw new Error("Invalid import selection.");
  const body = DialogImportRequestSchema.parse({
    kind: "dialog",
    operationId,
    items: canonical.items,
  });
  body.items.forEach(Object.freeze);
  Object.freeze(body.items);
  return Object.freeze(body);
}

export function verifyImportReceipt(
  scope: ImportScope,
  body: DialogImportRequest,
  receipt: DialogImportReceipt,
) {
  const requested = new Map(
    body.items.map((i) => [importKey(i.originProjectId, i.itemId), i.version]),
  );
  if (
    !same(receipt.targetProjectId, scope.targetProjectId) ||
    !same(receipt.importedBy, scope.actorId) ||
    !same(receipt.operationId, body.operationId) ||
    receipt.items.length !== requested.size ||
    receipt.items.some(
      (i) =>
        requested.get(importKey(i.originProjectId, i.originItemId)) !==
        i.requestedVersion,
    )
  )
    throw new ResearchScopeError(
      "Import receipt does not match the original request.",
    );
  return receipt;
}

export async function submitImport(
  scope: ImportScope,
  body: DialogImportRequest,
) {
  const receipt = await readResearch(
    scope.request,
    projectPath(scope.targetProjectId) + "/library/imports",
    DialogImportReceiptSchema,
    jsonWrite("POST", body),
  );
  return verifyImportReceipt(scope, body, receipt);
}

export async function checkImport(
  scope: ImportScope,
  body: DialogImportRequest,
  signal: AbortSignal,
) {
  const result = await readResearch(
    scope.request,
    projectPath(scope.targetProjectId) +
      "/library/imports/" +
      encodeURIComponent(body.operationId),
    DialogImportStatusSchema,
    { signal, cache: "no-store" },
  );
  return result.status === "committed"
    ? verifyImportReceipt(scope, body, result.receipt)
    : undefined;
}

/** Only a structured terminal client refusal, never a generic gateway/timeout error. */
export function definitiveImportRefusal(error: unknown) {
  return (
    error instanceof ResearchRequestError &&
    !!error.code &&
    (([
      "invalid_request",
      "not_found",
      "project_archived",
      "conflict",
      "invalid_language_evidence",
    ].includes(error.code) &&
      [400, 404, 409, 422].includes(error.status)) ||
      (error.status === 429 &&
        [
          "person_write_limit",
          "project_write_limit",
          "person_storage_limit",
          "project_storage_limit",
          "person_busy",
          "project_busy",
          "library_import_lookup_limit",
        ].includes(error.code)))
  );
}

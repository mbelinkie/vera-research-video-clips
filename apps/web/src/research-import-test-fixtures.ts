import {
  DialogImportSearchPageSchema,
  DialogImportReceiptSchema,
  type DialogImportRequest,
} from "@research-video/contracts";
import type { ImportRow } from "./research-import-data.ts";

export const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
export const actorId = id(1),
  targetProjectId = id(2),
  originId = id(3);
export const date = "2026-11-19T12:00:00.000Z";
export const project = {
  id: originId,
  name: "Other film",
  role: "editor" as const,
};
export function makeRow(n = 10, options: Partial<ImportRow> = {}): ImportRow {
  const p = options.project ?? project;
  return {
    project: p,
    item: {
      id: id(n),
      projectId: p.id,
      sourceId: id(9),
      createdBy: actorId,
      version: 1,
      kind: "quote",
      content: { text: "Exact quotation " + n },
      notes: "",
      topics: [],
      createdAt: date,
      updatedAt: date,
    },
    source: {
      id: id(9),
      projectId: p.id,
      version: 1,
      kind: "offline",
      details: {},
      bibliography: {},
    },
    loggerName: "Alex",
    copyStatus: "new",
    canImport: true,
    ...options,
  };
}
export function makePage(
  rows: ImportRow[] = [makeRow()],
  overrides: Partial<
    ReturnType<typeof DialogImportSearchPageSchema.parse>
  > = {},
) {
  return DialogImportSearchPageSchema.parse({
    targetProjectId,
    targetRole: "editor",
    projects: [project],
    loggers: [{ id: actorId, name: "Alex" }],
    hasMoreLoggers: false,
    results: rows,
    hasMore: false,
    ...overrides,
  });
}
export function makeReceipt(
  body: DialogImportRequest,
  status: "imported" | "already" | "deleted" | "unavailable" = "imported",
) {
  return DialogImportReceiptSchema.parse({
    kind: "dialog",
    operationId: body.operationId,
    targetProjectId,
    importedBy: actorId,
    importedAt: date,
    imported: status === "imported" ? body.items.length : 0,
    already: status === "already" ? body.items.length : 0,
    deleted: status === "deleted" ? body.items.length : 0,
    unavailable: status === "unavailable" ? body.items.length : 0,
    changed: 0,
    items: body.items.map((i, n) => ({
      status,
      originProjectId: i.originProjectId,
      originItemId: i.itemId,
      requestedVersion: i.version,
      ...(status === "imported" || status === "already"
        ? {
            originVersion: i.version,
            targetItemId: id(900 + n),
            targetVersion: 1,
          }
        : {}),
    })),
  });
}

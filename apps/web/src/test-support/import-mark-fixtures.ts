import type {
  LibraryImportOrigin,
  LibraryItem,
} from "@research-video/contracts";

const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
export const importMarkItem: Extract<LibraryItem, { kind: "quote" }> = {
  id: id(1),
  projectId: id(2),
  sourceId: id(3),
  createdBy: id(4),
  version: 1,
  notes: "",
  topics: [],
  kind: "quote",
  createdAt: "2026-11-19T12:00:00.000Z",
  updatedAt: "2026-11-19T12:00:00.000Z",
  content: { text: "Shade is infrastructure." },
  importProvenance: {
    originProjectId: id(5),
    originItemId: id(6),
    originVersion: 2,
    originProjectName: "Original project",
    importedBy: id(4),
    importedAt: "2026-11-19T12:00:00.000Z",
    operationId: id(7),
    importerDisplayName: "Marisol Vega",
    originalLoggerDisplayName: "Dana Ruiz",
    originalLoggedAt: "2026-10-18T12:00:00.000Z",
  },
};
export const importMarkOrigin: Extract<
  LibraryImportOrigin,
  { access: "member" }
> = {
  projectId: importMarkItem.projectId,
  itemId: importMarkItem.id,
  originProjectId: importMarkItem.importProvenance!.originProjectId,
  originItemId: importMarkItem.importProvenance!.originItemId,
  originVersion: 2,
  access: "member",
  currentProjectName: "Renamed project",
};

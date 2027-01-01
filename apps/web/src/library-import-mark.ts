import type {
  LibraryEntry,
  LibraryImportOrigin,
} from "@research-video/contracts";
import { addedDay } from "./source-row-data.ts";
import { libraryAddress, type LibraryAddress } from "./project-address.ts";

export function importProvenance(item: LibraryEntry) {
  return item.kind === "page" ? undefined : item.importProvenance;
}

function dayYear(value: string) {
  return `${addedDay(value)} ${new Date(value).getFullYear()}`;
}

function time(value: string) {
  const date = new Date(value);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

export type LibraryImportMark = {
  name: string;
  card: string;
  aria: string;
  importedBy: string;
  originally: string;
  loggedBy: string;
  unavailable: boolean;
  address?: LibraryAddress;
  href?: string;
  tooltip?: string;
};

/** Historical display is independent of live access. Never infer original
 * attribution from the copy's createdBy/createdAt. */
export function libraryImportMark(
  item: LibraryEntry,
  fallbackImporter = "",
  origin?: LibraryImportOrigin,
  now = new Date(),
): LibraryImportMark | undefined {
  const p = importProvenance(item);
  if (!p) return undefined;
  const name = p.originProjectName;
  const importer =
    p.importerDisplayName ?? (fallbackImporter || "Unknown importer");
  const date = dayYear(p.importedAt);
  const timestamp = `${date}, ${time(p.importedAt)}`;
  const cardDate =
    new Date(p.importedAt).getFullYear() === now.getFullYear()
      ? addedDay(p.importedAt)
      : date;
  const matching =
    origin?.projectId === item.projectId &&
    origin.itemId === item.id &&
    origin.originProjectId === p.originProjectId &&
    origin.originItemId === p.originItemId &&
    origin.originVersion === p.originVersion
      ? origin
      : undefined;
  const address =
    matching?.access === "member"
      ? { projectId: p.originProjectId, itemId: p.originItemId }
      : undefined;
  const introduction =
    matching?.access === "member" && matching.currentProjectName !== name
      ? `Imported from ${name}, now called ${matching.currentProjectName}.`
      : `${name}.`;
  return {
    name,
    card: `From ${name} · ${importer} · ${cardDate}`,
    aria: `Imported from project ${name}, imported by ${importer}, ${date}.`,
    importedBy: `${importer} · ${timestamp}`,
    originally: `${p.originItemId} in ${name}`,
    loggedBy:
      p.originalLoggerDisplayName && p.originalLoggedAt
        ? `${p.originalLoggerDisplayName} · ${dayYear(p.originalLoggedAt)}, in ${name}`
        : `Not recorded in import history`,
    unavailable: matching?.access === "unavailable",
    ...(address
      ? {
          address,
          href: libraryAddress(address),
          tooltip: `${introduction} Imported by ${importer}, ${timestamp}.`,
        }
      : {}),
  };
}

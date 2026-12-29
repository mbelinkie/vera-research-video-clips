import { z } from "zod";

const Id = z.uuid();
const Version = z.number().int().positive().max(2_147_483_647);

export const LibraryImportSelectionSchema = z.strictObject({
  itemId: Id,
  version: Version,
});

export const LibraryImportRequestSchema = z.strictObject({
  originProjectId: Id,
  operationId: Id,
  items: z.array(LibraryImportSelectionSchema).min(1).max(500),
});

export const LibraryImportProvenanceSchema = z.strictObject({
  originProjectId: Id,
  originProjectName: z.string().min(1),
  originItemId: Id,
  originVersion: Version,
  importedBy: Id,
  importedAt: z.iso.datetime({ offset: true }),
  operationId: Id,
});

export const LibraryImportMappingSchema = z.strictObject({
  originItemId: Id,
  originVersion: Version,
  targetItemId: Id,
  targetVersion: Version,
  status: z.enum(["imported", "skipped"]),
});

export const LibraryImportReceiptSchema = z.strictObject({
  operationId: Id,
  originProjectId: Id,
  originProjectName: z.string().min(1),
  importedBy: Id,
  importedAt: z.iso.datetime({ offset: true }),
  imported: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  items: z.array(LibraryImportMappingSchema).min(1).max(500),
});

export type LibraryImportSelection = z.infer<
  typeof LibraryImportSelectionSchema
>;
export type LibraryImportRequest = z.infer<typeof LibraryImportRequestSchema>;
export type LibraryImportProvenance = z.infer<
  typeof LibraryImportProvenanceSchema
>;
export type LibraryImportReceipt = z.infer<typeof LibraryImportReceiptSchema>;

/** Normalize UUID spelling and exact repeats before computing receipt identity. */
export function canonicalImportSelection(
  items: readonly LibraryImportSelection[],
): { ok: true; items: LibraryImportSelection[] } | { ok: false } {
  const versions = new Map<string, number>();
  for (const item of items) {
    const id = item.itemId.toLowerCase();
    const prior = versions.get(id);
    if (prior !== undefined && prior !== item.version) return { ok: false };
    versions.set(id, item.version);
  }
  return {
    ok: true,
    items: [...versions.keys()].sort().map((itemId) => ({
      itemId,
      version: versions.get(itemId)!,
    })),
  };
}

/** Dialog ticks identify a version in an origin, not a target item. */
export const DialogImportSelectionSchema = LibraryImportSelectionSchema.extend({
  originProjectId: Id,
});
export const DialogImportSelectionListSchema = z
  .array(DialogImportSelectionSchema)
  .min(1)
  .max(500);
export type DialogImportSelection = z.infer<typeof DialogImportSelectionSchema>;

/** Search status is advisory; the write transaction rechecks current copies. */
export const LibraryImportCopyStatusSchema = z.enum([
  "new",
  "earlier",
  "already",
]);

export function canonicalDialogSelection(
  items: readonly DialogImportSelection[],
): { ok: true; items: DialogImportSelection[] } | { ok: false } {
  const origins = new Map<string, LibraryImportSelection[]>();
  for (const item of items) {
    const origin = item.originProjectId.toLowerCase();
    const entries = origins.get(origin) ?? [];
    entries.push({ itemId: item.itemId, version: item.version });
    origins.set(origin, entries);
  }
  const normalized: DialogImportSelection[] = [];
  for (const originProjectId of [...origins.keys()].sort()) {
    const selection = canonicalImportSelection(origins.get(originProjectId)!);
    if (!selection.ok) return { ok: false };
    for (const item of selection.items)
      normalized.push({ originProjectId, ...item });
  }
  return { ok: true, items: normalized };
}

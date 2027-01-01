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

export const LibraryImportProvenanceSchema = z
  .strictObject({
    originProjectId: Id,
    originProjectName: z.string().min(1),
    originItemId: Id,
    originVersion: Version,
    importedBy: Id,
    importedAt: z.iso.datetime({ offset: true }),
    operationId: Id,
    importerDisplayName: z.string().trim().min(1).optional(),
    originalLoggerDisplayName: z.string().trim().min(1).optional(),
    originalLoggedAt: z.iso.datetime({ offset: true }).optional(),
  })
  .refine(
    (p) =>
      (p.originalLoggerDisplayName === undefined) ===
      (p.originalLoggedAt === undefined),
    { message: "Original logger and timestamp must be supplied together." },
  );

// Live authorization is deliberately separate from immutable history.
const importOriginIdentity = {
  projectId: Id,
  itemId: Id,
  originProjectId: Id,
  originItemId: Id,
  originVersion: Version,
};
export const LibraryImportOriginSchema = z.discriminatedUnion("access", [
  z.strictObject({
    ...importOriginIdentity,
    access: z.literal("member"),
    currentProjectName: z.string().min(1),
  }),
  z.strictObject({
    ...importOriginIdentity,
    access: z.literal("archived"),
  }),
  z.strictObject({
    ...importOriginIdentity,
    access: z.literal("unavailable"),
  }),
]);
export type LibraryImportOrigin = z.infer<typeof LibraryImportOriginSchema>;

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

export const DialogImportRequestSchema = z.strictObject({
  kind: z.literal("dialog"),
  operationId: Id,
  items: DialogImportSelectionListSchema,
});
export type DialogImportRequest = z.infer<typeof DialogImportRequestSchema>;
export const LibraryImportCommandSchema = z.union([
  LibraryImportRequestSchema,
  DialogImportRequestSchema,
]);

const dialogOutcomeIdentity = {
  originProjectId: Id,
  originItemId: Id,
  requestedVersion: Version,
};
const dialogCopyIdentity = {
  ...dialogOutcomeIdentity,
  originVersion: Version,
  targetItemId: Id,
  targetVersion: Version,
};

export const DialogImportOutcomeSchema = z.discriminatedUnion("status", [
  z.strictObject({ ...dialogCopyIdentity, status: z.literal("imported") }),
  z.strictObject({ ...dialogCopyIdentity, status: z.literal("already") }),
  z.strictObject({ ...dialogOutcomeIdentity, status: z.literal("deleted") }),
  z.strictObject({
    ...dialogOutcomeIdentity,
    status: z.literal("unavailable"),
  }),
]);
export type DialogImportOutcome = z.infer<typeof DialogImportOutcomeSchema>;

export const DialogImportReceiptSchema = z
  .strictObject({
    kind: z.literal("dialog"),
    operationId: Id,
    targetProjectId: Id,
    importedBy: Id,
    importedAt: z.iso.datetime({ offset: true }),
    imported: z.number().int().nonnegative(),
    already: z.number().int().nonnegative(),
    deleted: z.number().int().nonnegative(),
    unavailable: z.number().int().nonnegative(),
    changed: z.number().int().nonnegative(),
    items: z.array(DialogImportOutcomeSchema).min(1).max(500),
  })
  .superRefine((receipt, ctx) => {
    const keys = new Set<string>();
    const targets = new Set<string>();
    const counts = {
      imported: 0,
      already: 0,
      deleted: 0,
      unavailable: 0,
      changed: 0,
    };
    const invalid = (message: string) =>
      ctx.addIssue({ code: "custom", message });
    for (const row of receipt.items) {
      const key = JSON.stringify([
        row.originProjectId.toLowerCase(),
        row.originItemId.toLowerCase(),
      ]);
      if (
        keys.has(key) ||
        row.originProjectId.toLowerCase() ===
          receipt.targetProjectId.toLowerCase()
      )
        invalid("Invalid or repeated origin identity.");
      keys.add(key);
      counts[row.status]++;
      if (row.status === "imported" || row.status === "already") {
        const target = row.targetItemId.toLowerCase();
        if (
          targets.has(target) ||
          target === row.originItemId.toLowerCase() ||
          (row.status === "imported" && row.targetVersion !== 1) ||
          row.originVersion < row.requestedVersion
        )
          invalid("Invalid or repeated copy identity.");
        targets.add(target);
        if (
          row.status === "imported" &&
          row.originVersion !== row.requestedVersion
        )
          counts.changed++;
      }
    }
    if (
      Object.entries(counts).some(
        ([key, count]) => receipt[key as keyof typeof counts] !== count,
      )
    )
      invalid("Import counts do not match outcomes.");
  });
export type DialogImportReceipt = z.infer<typeof DialogImportReceiptSchema>;

export const DialogImportStatusSchema = z.discriminatedUnion("status", [
  z.strictObject({
    status: z.literal("committed"),
    receipt: DialogImportReceiptSchema,
  }),
  z.strictObject({ status: z.literal("unknown") }),
]);
export type DialogImportStatus = z.infer<typeof DialogImportStatusSchema>;

import {
  SourceSnapshotRowSchema,
  ItemSnapshotRowSchema,
  type LibrarySource,
  type LibraryItem,
} from "@research-video/contracts";

export function sourceSnapshotRows(
  rows: readonly Pick<
    LibrarySource,
    "id" | "projectId" | "version" | "addedBy" | "addedAt" | "hidden"
  >[],
) {
  return [...rows]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((row) =>
      SourceSnapshotRowSchema.parse({
        id: row.id,
        projectId: row.projectId,
        version: row.version,
        addedBy: row.addedBy ?? null,
        addedAt: row.addedAt ?? null,
        hidden: row.hidden ?? false,
      }),
    );
}

type ItemSnapshotSource = Pick<
  LibraryItem,
  | "id"
  | "projectId"
  | "sourceId"
  | "version"
  | "createdBy"
  | "createdAt"
  | "hidden"
>;

/** Newest first, as the server orders it, unless the request sorts otherwise. */
export function itemSnapshotRows<T extends ItemSnapshotSource>(
  rows: readonly T[],
  order: (a: T, b: T) => number = (a, b) =>
    b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id),
) {
  return [...rows].sort(order).map((row) =>
    ItemSnapshotRowSchema.parse({
      id: row.id,
      projectId: row.projectId,
      sourceId: row.sourceId,
      version: row.version,
      createdBy: row.createdBy,
      createdAt: row.createdAt,
      hidden: row.hidden ?? false,
    }),
  );
}

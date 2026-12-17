/** The arrival baseline is a complete, authorized, unfiltered project read.
 * A known identity stays known even if hidden, deleted or edited. */
export type ArrivalRecord = {
  id: string;
  actor: string | null | undefined;
  createdAt: string | null | undefined;
  hidden?: boolean | undefined;
};
export type ArrivalState = {
  known: ReadonlySet<string>;
  pending: ReadonlyMap<string, ArrivalRecord>;
  fresh: ReadonlySet<string>;
  /** An older record missed during offset pagination is not a new save. */
  baselineTime: number;
};

export function observeArrivals(
  prior: ArrivalState | undefined,
  records: readonly ArrivalRecord[],
  self: string | undefined,
): ArrivalState {
  const known = new Set(prior?.known);
  const pending = new Map<string, ArrivalRecord>();
  const fresh = new Set(prior?.fresh);
  let baselineTime = prior?.baselineTime ?? -Infinity;
  for (const record of records) {
    const created = Date.parse(record.createdAt ?? "");
    if (!prior && Number.isFinite(created))
      baselineTime = Math.max(baselineTime, created);
    if (
      !record.hidden &&
      self &&
      record.actor &&
      record.actor !== self &&
      (prior?.pending.has(record.id) ||
        (prior && !known.has(record.id) && created > baselineTime))
    ) {
      pending.set(record.id, record);
      fresh.add(record.id);
    }
    known.add(record.id);
  }
  return { known, pending, fresh, baselineTime };
}

export function acknowledgeArrivals(
  state: ArrivalState,
  ids: readonly string[],
) {
  const pending = new Map(state.pending);
  for (const id of ids) pending.delete(id);
  return { ...state, pending };
}

export function arrivalText(
  arrivals: readonly ArrivalRecord[],
  name: (id: string) => string,
) {
  const names = [...new Set(arrivals.map((r) => r.actor))]
    .flatMap((id) => (id ? [name(id)] : []))
    .filter(Boolean);
  return `${arrivals.length} new item${arrivals.length === 1 ? "" : "s"} above${names.length ? ` · added by ${names.join(" and ")}` : ""}`;
}

/** A group is only an exact persisted import operation, never actor/date
 * proximity. The current catalog has no such metadata; no production caller
 * constructs these records until the import contract supplies it. */
export type GroupedArrival = ArrivalRecord & { importOperationId: string };
export function exactImportItems<T extends GroupedArrival>(
  records: readonly T[],
  operationId: string,
): T[] {
  return operationId
    ? records.filter((r) => !r.hidden && r.importOperationId === operationId)
    : [];
}

/** The future operation receipt must supply the importer, source project and
 * formatted actual import date. No caller derives them from item timestamps. */
export function groupedArrivalView(
  records: readonly GroupedArrival[],
  receipt: {
    operationId: string;
    importerName: string;
    originProject: string;
    dateLabel: string;
  },
) {
  const ids = [
    ...new Set(exactImportItems(records, receipt.operationId).map((r) => r.id)),
  ];
  if (!ids.length) return undefined;
  const count = ids.length;
  return {
    ids,
    notice: `${receipt.importerName} imported ${count} item${count === 1 ? "" : "s"} from ${receipt.originProject}`,
    chip: `Imported by ${receipt.importerName} · ${receipt.dateLabel} (${count})`,
  };
}

export type ScrollRow = { id: string; top: number; bottom: number };

/** Prefer the first visible row; if paging removed it, retain the closest
 * surviving neighbor at its own prior screen offset. */
export function scrollAnchorCandidates(
  rows: readonly ScrollRow[],
  top: number,
  bottom: number,
) {
  const first = rows.findIndex((r) => r.bottom > top && r.top < bottom);
  if (first < 0) return [];
  return [...rows].sort(
    (a, b) =>
      Math.abs(a.top - rows[first]!.top) - Math.abs(b.top - rows[first]!.top),
  );
}

export function scrollAnchorDelta(
  prior: readonly ScrollRow[],
  current: readonly ScrollRow[],
) {
  const byId = new Map(current.map((row) => [row.id, row]));
  for (const row of prior) {
    const next = byId.get(row.id);
    if (next) return next.top - row.top;
  }
  return undefined;
}

export function arrivalPage(
  ordered: readonly { id: string; hidden?: boolean | undefined }[],
  id: string,
  pageSize: number,
) {
  const index = ordered.filter((r) => !r.hidden).findIndex((r) => r.id === id);
  return index < 0 ? undefined : Math.floor(index / pageSize);
}

/** The selected detail is independently identified, not the page's index. */
export function selectedCatalogItem<T extends { id: string; version: number }>(
  page: readonly T[] | undefined,
  snapshot: readonly T[] | undefined,
  id: string,
  pinned?: T,
): T | undefined {
  const candidates = [
    page?.find((r) => r.id === id),
    snapshot?.find((r) => r.id === id),
    pinned?.id === id ? pinned : undefined,
  ];
  return candidates.reduce<T | undefined>(
    (best, item) =>
      item && (!best || item.version > best.version) ? item : best,
    undefined,
  );
}

/** A compact snapshot carries authoritative existence/visibility, never a
 * detail body. Keep a page or independently read detail only while its
 * identity is present; prefer matching visibility at equal version. */
export function selectedSnapshotItem<
  T extends { id: string; version: number; hidden?: boolean | undefined },
>(
  page: readonly T[] | undefined,
  snapshot:
    readonly { id: string; version: number; hidden: boolean }[] | undefined,
  id: string,
  pinned?: T,
): T | undefined {
  const identity = snapshot?.find((row) => row.id === id);
  if (snapshot && !identity) return undefined;
  const candidates = [
    page?.find((row) => row.id === id),
    pinned?.id === id ? pinned : undefined,
  ];
  if (!identity) return selectedCatalogItem(page, undefined, id, pinned);
  return candidates.reduce<T | undefined>(
    (best, row) =>
      row &&
      row.version >= identity.version &&
      (row.version > identity.version || !!row.hidden === identity.hidden) &&
      (!best || row.version > best.version)
        ? row
        : best,
    undefined,
  );
}

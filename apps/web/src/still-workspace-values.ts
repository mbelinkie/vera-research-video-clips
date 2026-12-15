import type { LibraryItem } from "@research-video/contracts";
import { ResearchScopeError, verifyItem } from "./research-library-data.ts";

export type StillScope = {
  projectId: string;
  sourceId?: string | undefined;
  itemId?: string | undefined;
};

export function verifyStillReceipt(item: LibraryItem, scope: StillScope) {
  verifyItem(item, scope.projectId, scope.sourceId);
  if (item.kind !== "still" || (scope.itemId && item.id !== scope.itemId))
    throw new ResearchScopeError("The still response was invalid.");
  return item;
}

export function canCropStill(
  canWrite: boolean,
  itemId: string,
  asset: {
    itemId?: string;
    displayUrl?: string;
    byReference?: boolean;
    loading: boolean;
    unavailable: boolean;
  },
) {
  return (
    canWrite &&
    asset.itemId === itemId &&
    !!asset.displayUrl &&
    !asset.byReference &&
    !asset.loading &&
    !asset.unavailable
  );
}

/** A late receipt must not change a closed or replaced workspace. */
export function acceptsStillWrite(
  current: AbortController | null,
  started: AbortController,
) {
  return current === started && !started.signal.aborted;
}

/** A full authorized snapshot can remove records, but never regresses an
 * acknowledged version or replaces an unchanged record object. */
export function reconcileStillRecords(
  previous: readonly LibraryItem[],
  incoming: readonly LibraryItem[],
): LibraryItem[] {
  const prior = new Map(previous.map((item) => [item.id, item]));
  return incoming.map((item) => {
    const existing = prior.get(item.id);
    return existing && existing.version >= item.version ? existing : item;
  });
}

/** Only the first successful load of a scoped source chooses a default. */
export function refreshedStillSelection(
  selectedId: string,
  incoming: readonly LibraryItem[],
  initialScopedLoad: boolean,
) {
  if (selectedId)
    return incoming.some((item) => item.id === selectedId) ? selectedId : "";
  return initialScopedLoad ? (incoming[0]?.id ?? "") : "";
}

import type { LibraryItem } from "@research-video/contracts";
import { verifyItem } from "./research-library-data.ts";

export type StillScope = {
  projectId: string;
  sourceId?: string | undefined;
  itemId?: string | undefined;
};

export function verifyStillReceipt(item: LibraryItem, scope: StillScope) {
  verifyItem(item, scope.projectId, scope.sourceId);
  if (item.kind !== "still" || (scope.itemId && item.id !== scope.itemId))
    throw new Error("The still response was invalid.");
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

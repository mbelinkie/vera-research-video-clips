import {
  hasNewerSavedPage,
  sameDisplayedHead,
  type DisplayPage,
} from "./page-workspace-data.ts";

// Local display metadata only; not a server response/command schema.
// A caller must supply the actual scoped base receipt of the pending capture.
export type PendingPageRecapture = Readonly<{
  projectId: string;
  sourceId: string;
  pageId: string;
  baseRevision: number;
  baseRevisionHash: string;
}>;

export type PageRecaptureState =
  "neutral" | "view-latest-saved-revision" | "review-recapture";

export function selectPageRecaptureState(
  opened: DisplayPage | null | undefined,
  latest: DisplayPage | null | undefined,
  pending?: PendingPageRecapture | null,
): PageRecaptureState {
  if (!opened || !latest) return "neutral";
  if (hasNewerSavedPage(opened, latest)) return "view-latest-saved-revision";
  if (!sameDisplayedHead(opened, latest) || !pending) return "neutral";
  return pending.projectId === latest.projectId &&
    pending.sourceId === latest.sourceId &&
    pending.pageId === latest.id &&
    pending.baseRevision === latest.head.revision &&
    pending.baseRevisionHash === latest.head.revisionHash
    ? "review-recapture"
    : "neutral";
}

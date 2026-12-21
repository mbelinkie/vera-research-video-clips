import type { z } from "zod";
import type {
  LibraryItem,
  StillAssetManifest,
} from "@research-video/contracts";
import {
  type CaptureReceiptSchema,
  ResearchScopeError,
  type ResearchRequest,
  verifyItem,
} from "./research-library-data.ts";

export function safeExternalUrl(value: string | undefined) {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    return ["http:", "https:"].includes(parsed.protocol) &&
      !parsed.username &&
      !parsed.password
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

export function stillProvenanceLink(
  pageStill: boolean,
  manifest: { loaded?: boolean; data?: StillAssetManifest | null },
  citation: string | undefined,
) {
  const fallback = safeExternalUrl(citation);
  if (!pageStill || !manifest.loaded) return fallback;
  return safeExternalUrl(manifest.data?.provenance.pageUrl) ?? fallback;
}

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

export type CaptureCropTarget = {
  projectId: string;
  sourceId: string;
  captureId: string;
  role: "top" | "passage";
  revisionId: string;
  width: number;
  height: number;
};

// Keep the session identity after finishing a crop so a view change does not
// remount an open Stills workspace or discard a subsequent ordinary draft.
export type CaptureCropSession = {
  request: ResearchRequest;
  projectId: string;
  sourceId: string;
  sequence: number;
  target?: CaptureCropTarget;
};

export function chooseCaptureCropSession(
  previous: CaptureCropSession | undefined,
  request: ResearchRequest,
  target?: CaptureCropTarget,
): CaptureCropSession | undefined {
  if (!target)
    return previous?.request === request && previous.target
      ? undefined
      : previous;
  return {
    request,
    projectId: target.projectId,
    sourceId: target.sourceId,
    sequence: (previous?.sequence ?? 0) + 1,
    target,
  };
}

export function finishCaptureCropSession(
  current: CaptureCropSession | undefined,
  expected: CaptureCropSession,
): CaptureCropSession | undefined {
  if (current !== expected || !current.target) return current;
  const { target: _target, ...finished } = current;
  return finished;
}

export function captureCropTarget(
  projectId: string,
  sourceId: string,
  receipt: z.infer<typeof CaptureReceiptSchema>,
  role: CaptureCropTarget["role"],
): CaptureCropTarget | undefined {
  if (!projectId || receipt.sourceId !== sourceId) return;
  const assets = receipt.assets.filter((asset) => asset.role === role);
  const asset = assets[0];
  if (
    assets.length !== 1 ||
    !asset ||
    !Number.isSafeInteger(asset.width) ||
    asset.width <= 0 ||
    !Number.isSafeInteger(asset.height) ||
    asset.height <= 0
  )
    return;
  return {
    projectId,
    sourceId,
    captureId: receipt.captureId,
    role,
    revisionId: asset.revisionId,
    width: asset.width,
    height: asset.height,
  };
}

export function captureCropKey(target: CaptureCropTarget) {
  return JSON.stringify([
    target.projectId,
    target.sourceId,
    target.captureId,
    target.role,
    target.revisionId,
    target.width,
    target.height,
  ]);
}

export function captureCropPath(target: CaptureCropTarget) {
  return `/cloud-api/api/projects/${target.projectId}/extension-captures/${target.captureId}/assets/${target.role}?revisionId=${target.revisionId}`;
}

export type CaptureCropPreview = {
  key: string;
  url?: string;
  width?: number;
  height?: number;
  loading: boolean;
  unavailable: boolean;
};

export function canCropCapture(
  canWrite: boolean,
  target: CaptureCropTarget,
  scope: StillScope,
  preview: CaptureCropPreview,
) {
  return (
    canWrite &&
    target.projectId === scope.projectId &&
    target.sourceId === scope.sourceId &&
    preview.key === captureCropKey(target) &&
    !!preview.url &&
    !preview.loading &&
    !preview.unavailable &&
    Number.isSafeInteger(target.width) &&
    target.width > 0 &&
    Number.isSafeInteger(target.height) &&
    target.height > 0 &&
    preview.width === target.width &&
    preview.height === target.height
  );
}

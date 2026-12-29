import { useEffect, useRef, useState } from "react";
import {
  DialogImportReceiptSchema,
  type DialogImportReceipt,
  type LibraryEntry,
} from "@research-video/contracts";
import {
  catalogDetailReader,
  readItemSnapshot,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

/** A new transport cannot safely accept the old dialog's receipt. Notify only
 * the same actor in the same Library, without carrying over private selections. */
export function importSessionInterrupted(
  prior:
    | {
        open: boolean;
        request: ResearchRequest;
        projectId: string;
        actorId: string;
      }
    | undefined,
  request: ResearchRequest,
  projectId: string,
  actorId: string | undefined,
) {
  return (
    !!prior?.open &&
    prior.request !== request &&
    prior.projectId === projectId &&
    prior.actorId === actorId
  );
}

export function importedTargetIds(
  receipt: DialogImportReceipt,
  projectId: string,
  actorId: string,
) {
  const parsed = DialogImportReceiptSchema.safeParse(receipt);
  if (
    !parsed.success ||
    parsed.data.targetProjectId !== projectId ||
    parsed.data.importedBy !== actorId ||
    !parsed.data.imported
  )
    return undefined;
  return parsed.data.items.flatMap((row) =>
    row.status === "imported" ? [row.targetItemId] : [],
  );
}

/** Resolve only committed target identities, in Library order, regardless of
 * ordinary filters or page boundaries. A hidden/deleted copy drops out of the
 * view; an authorization or scope failure must not publish partial results. */
export function importedLibraryReader(
  request: ResearchRequest,
  projectId: string,
  ids: readonly string[],
) {
  const wanted = new Set(ids);
  const readers = new Map(
    ids.map((id) => [id, catalogDetailReader(request, projectId, id)]),
  );
  let cached = new Map<string, LibraryEntry>();
  return async (signal: AbortSignal): Promise<LibraryEntry[]> => {
    try {
      const snapshot = await readItemSnapshot(request, projectId, signal);
      const matching = snapshot.filter(
        (row) => wanted.has(row.id) && !row.hidden,
      );
      const rows: LibraryEntry[] = [];
      for (let index = 0; index < matching.length; index += 8) {
        const batch = await Promise.all(
          matching.slice(index, index + 8).map(async (row) => {
            const prior = cached.get(row.id);
            if (
              prior?.version === row.version &&
              prior.sourceId === row.sourceId
            )
              return prior;
            try {
              const item = await readers.get(row.id)!(signal);
              if (item.sourceId !== row.sourceId || item.version < row.version)
                throw new ResearchScopeError(
                  "Import target identity or version changed unexpectedly.",
                );
              return item.hidden ? undefined : item;
            } catch (error) {
              // A copy may have been deleted between the identity and body
              // reads. Only a fresh authorized snapshot can confirm that.
              if (
                !(error instanceof ResearchRequestError) ||
                error.status !== 404
              )
                throw error;
              const fresh = await readItemSnapshot(request, projectId, signal);
              if (fresh.some((item) => item.id === row.id && !item.hidden))
                throw error;
              return undefined;
            }
          }),
        );
        signal.throwIfAborted();
        rows.push(...batch.filter((item): item is LibraryEntry => !!item));
      }
      cached = new Map(rows.map((item) => [item.id, item]));
      return rows;
    } catch (error) {
      if (!signal.aborted) cached.clear();
      throw error;
    }
  };
}

export function importToastMessage(receipt: DialogImportReceipt) {
  return [
    `Imported ${receipt.imported} item${receipt.imported === 1 ? "" : "s"}`,
    receipt.already
      ? `${receipt.already} ${receipt.already === 1 ? "was" : "were"} already here`
      : "",
    receipt.deleted
      ? `${receipt.deleted} ${receipt.deleted === 1 ? "was deleted in its own project before the import, so it was skipped" : "were deleted in their own projects before the import, so they were skipped"}`
      : "",
    receipt.changed
      ? `${receipt.changed} had changed since you ticked ${receipt.changed === 1 ? "it, so the latest version was imported" : "them, so the latest versions were imported"}`
      : "",
    receipt.unavailable ? `${receipt.unavailable} unavailable` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

export function ImportReceiptToast({
  receipt,
  onDismiss,
}: {
  receipt: DialogImportReceipt;
  onDismiss: () => void;
}) {
  const [hover, setHover] = useState(false);
  const [focus, setFocus] = useState(false);
  const remaining = useRef(10_000);
  useEffect(() => {
    if (hover || focus) return;
    const start = performance.now();
    const timer = window.setTimeout(onDismiss, remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(
        0,
        remaining.current - (performance.now() - start),
      );
    };
  }, [hover, focus, onDismiss]);
  return (
    <div
      className="ri-receipt-toast"
      data-cmt-toast="1"
      onPointerEnter={() => setHover(true)}
      onPointerLeave={() => setHover(false)}
      onFocus={() => setFocus(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setFocus(false);
      }}
    >
      <span role="status">{importToastMessage(receipt)}</span>
      <button
        type="button"
        aria-label="Dismiss import notice"
        onClick={onDismiss}
      >
        ×
      </button>
    </div>
  );
}

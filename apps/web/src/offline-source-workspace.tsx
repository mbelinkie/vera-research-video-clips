import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { LibrarySource } from "@research-video/contracts";
import { listAllItems, type ResearchRequest } from "./research-library-data.ts";
import { useResearchRead } from "./research-catalog.tsx";
import { CitationEditor } from "./web-page-workspace.tsx";
import type { QuoteItem } from "./typed-quote-model.ts";
import { LiftedSourceStatus } from "./lifted/source-status.generated.tsx";
import { LiftedOfflineSourceQuotes } from "./lifted/offline-source-quotes.generated.tsx";
import {
  offlineSourceStatusValues,
  offlineSourceQuoteValues,
  pendingOfflineQuoteFocus,
} from "./lifted/offline-source-values.ts";
import "./offline-source-workspace.css";

/** Retire the temporary receipt only once an authoritative read catches up. */
export function offlineReceiptRead(
  source: LibrarySource,
  rows: readonly QuoteItem[],
  receipt: QuoteItem,
): boolean {
  return (
    pendingOfflineQuoteFocus(source, receipt) !== undefined &&
    rows.some(
      (row) =>
        row.kind === "quote" &&
        row.projectId === source.projectId &&
        row.sourceId === source.id &&
        row.id === receipt.id &&
        row.version >= receipt.version,
    )
  );
}

export async function loadOfflineQuotes(
  request: ResearchRequest,
  source: Pick<LibrarySource, "id" | "projectId">,
  signal: AbortSignal,
): Promise<QuoteItem[]> {
  const items = await listAllItems(request, source.projectId, signal, {
    kind: "quote",
    sourceId: source.id,
  });
  return items.filter((item): item is QuoteItem => item.kind === "quote");
}

export function OfflineSourceWorkspace({
  request,
  source,
  refresh,
  canWrite,
  currentUserId,
  receipt,
  onReceiptRead,
  onSourceChange,
  onManualQuote,
}: {
  request: ResearchRequest;
  source: LibrarySource;
  refresh: number;
  canWrite: boolean;
  currentUserId?: string | undefined;
  receipt?: QuoteItem | undefined;
  onReceiptRead(item: QuoteItem): void;
  onSourceChange(source: LibrarySource): void;
  onManualQuote(item?: QuoteItem): void;
}) {
  const { id, projectId } = source;
  const [retry, setRetry] = useState(0);
  const load = useCallback(
    (signal: AbortSignal) =>
      loadOfflineQuotes(request, { id, projectId }, signal),
    [request, id, projectId],
  );
  const read = useResearchRead(load, true, refresh + retry, true);
  const root = useRef<HTMLDivElement>(null);
  const focused = useRef<{ receipt: QuoteItem; row: HTMLElement } | undefined>(
    undefined,
  );
  const status = offlineSourceStatusValues(source, canWrite, () => {
    if (canWrite) onManualQuote();
  });
  const rows = read.data ?? [];
  const values = offlineSourceQuoteValues(source, rows, {
    canWrite,
    ...(currentUserId ? { currentUserId } : {}),
    ...(receipt ? { receipt } : {}),
    onEdit: (item) => {
      if (canWrite) onManualQuote(item);
    },
  });

  useLayoutEffect(() => {
    // Generated markup deliberately stays untouched. Controls without a live
    // action remain visually faithful but are semantically unavailable.
    const controls =
      root.current?.querySelectorAll<HTMLButtonElement>("[data-lq] button");
    for (const button of controls ?? []) {
      const edit = button.dataset.f === "lq-edit";
      const unavailable = !edit || !canWrite;
      if (unavailable) {
        button.setAttribute("aria-disabled", "true");
        button.dataset.offlineUnavailable = "true";
      } else {
        button.removeAttribute("aria-disabled");
        delete button.dataset.offlineUnavailable;
      }
    }
    const targetId = pendingOfflineQuoteFocus(source, receipt);
    if (receipt && targetId) {
      // Scope to this mounted source, compare literal identity, never text.
      const row = Array.from(
        root.current?.querySelectorAll<HTMLElement>("[data-lq]") ?? [],
      ).find((element) => element.dataset.lq === targetId);
      const previous = focused.current;
      // The lift uses positional keys. If a delayed page inserts a row ahead
      // of the focused receipt, preserve its identity only while focus is
      // still on that same DOM node. Never steal focus back from the user.
      const shifted =
        previous?.receipt === receipt &&
        document.activeElement === previous.row &&
        previous.row !== row;
      if (row && (previous?.receipt !== receipt || shifted)) {
        row.focus();
        if (document.activeElement === row) focused.current = { receipt, row };
      }
    }
    if (
      receipt &&
      focused.current?.receipt === receipt &&
      read.data &&
      offlineReceiptRead(source, read.data, receipt)
    )
      onReceiptRead(receipt);
  }, [source, receipt, read.data, canWrite, onReceiptRead]);

  return (
    <div className="research-detail offline-source-workspace" ref={root}>
      <CitationEditor
        request={request}
        source={source}
        canWrite={canWrite}
        onSourceChange={onSourceChange}
      />
      {status && <LiftedSourceStatus {...status} />}
      {read.error && (
        <p role="alert">
          {read.error}{" "}
          <button type="button" onClick={() => setRetry((value) => value + 1)}>
            Try again
          </button>
        </p>
      )}
      {!read.loaded && !read.error && <p role="status">Loading quotes…</p>}
      {read.loaded && !values.other.hasLogged && <p>No quotes logged yet.</p>}
      <LiftedOfflineSourceQuotes {...values} />
    </div>
  );
}

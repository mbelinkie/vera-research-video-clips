import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type SyntheticEvent,
} from "react";
import type { LibrarySource } from "@research-video/contracts";
import {
  listAllItems,
  projectPath,
  type ResearchRequest,
} from "./research-library-data.ts";
import { useMemberNames } from "./video-rail-records.ts";
import { useResearchImage, useResearchRead } from "./research-catalog.tsx";
import { CitationEditor } from "./web-page-workspace.tsx";
import type { QuoteItem } from "./typed-quote-model.ts";
import { LiftedSourceStatus } from "./lifted/source-status.generated.tsx";
import { LiftedOfflineSourceBody } from "./lifted/offline-source-body.generated.tsx";
import { LiftedOfflineSourceQuotes } from "./lifted/offline-source-quotes.generated.tsx";
import {
  offlineSourceStatusValues,
  offlineQuoteControlReason,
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
  onLibrary,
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
  onLibrary(item: QuoteItem): void;
}) {
  const { id, projectId } = source;
  const cover = useResearchImage(
    request,
    `${projectPath(projectId)}/library-reference-pictures/source/${id}/display`,
    refresh,
  );
  const [retry, setRetry] = useState(0);
  const [tip, setTip] = useState<{
    left: number;
    top: number;
    reason: string;
  }>();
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
  const status = offlineSourceStatusValues(
    source,
    canWrite && !read.refused,
    () => {
      if (canWrite && !read.refused) onManualQuote();
    },
  );
  const rows = read.data ?? [];
  const { memberName } = useMemberNames(request, projectId, true, refresh);
  const values = offlineSourceQuoteValues(source, rows, {
    canWrite,
    refused: read.refused,
    ...(currentUserId ? { currentUserId } : {}),
    ...(receipt && !read.refused ? { receipt } : {}),
    authorName: (userId) =>
      userId === currentUserId ? "You" : memberName(userId),
    onLibrary: (item) => {
      if (!read.refused) onLibrary(item);
    },
    onEdit: (item) => {
      if (canWrite && !read.refused) onManualQuote(item);
    },
  });

  useLayoutEffect(() => {
    // Generated markup deliberately stays untouched. Controls without a live
    // action remain visually faithful but are semantically unavailable.
    const controls =
      root.current?.querySelectorAll<HTMLButtonElement>("[data-lq] button");
    for (const button of controls ?? []) {
      const edit = button.dataset.f === "lq-edit";
      const unavailable = offlineQuoteControlReason(
        !!read.refused,
        canWrite,
        edit,
      );
      if (unavailable) {
        button.setAttribute("aria-disabled", "true");
        button.dataset.offlineUnavailable = "true";
        button.setAttribute("aria-description", unavailable);
      } else {
        button.removeAttribute("aria-disabled");
        delete button.dataset.offlineUnavailable;
        button.removeAttribute("aria-description");
      }
    }
    const targetId = pendingOfflineQuoteFocus(source, receipt);
    if (receipt && targetId) {
      // Scope to this mounted source, compare literal identity, never text.
      const row = Array.from(
        root.current?.querySelectorAll<HTMLElement>("[data-lq]") ?? [],
      ).find((element) => element.dataset.lq === targetId);
      const previous = focused.current;
      // If a delayed page replaces the focused receipt node, preserve its
      // identity only while focus is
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
  }, [source, receipt, read.data, read.refused, canWrite, onReceiptRead]);

  // Refused actions keep the design styles and explain the actual denial.
  const pointTo = (event: SyntheticEvent) => {
    const control = (event.target as Element).closest?.(
      "[data-offline-unavailable]",
    );
    const frame = root.current?.getBoundingClientRect();
    if (!control || !frame) return setTip(undefined);
    const box = control.getBoundingClientRect();
    const reason = offlineQuoteControlReason(
      !!read.refused,
      canWrite,
      control.matches('[data-f="lq-edit"]'),
    );
    if (!reason) return setTip(undefined);
    setTip({
      left: box.left - frame.left,
      top: box.bottom - frame.top + 6,
      reason,
    });
  };

  return (
    <div
      className="research-detail offline-source-workspace"
      ref={root}
      onPointerOver={pointTo}
      onPointerLeave={() => setTip(undefined)}
      onFocus={pointTo}
      onBlur={() => setTip(undefined)}
    >
      {cover?.url && (
        <div className="typed-quotes-picture">
          <img src={cover.url} alt="Source cover photo" />
        </div>
      )}
      <LiftedOfflineSourceBody
        status={status && <LiftedSourceStatus {...status} />}
        moments={null}
        logged={
          <>
            {read.error && (
              <p role="alert">
                {read.error}{" "}
                <button
                  type="button"
                  onClick={() => setRetry((value) => value + 1)}
                >
                  Try again
                </button>
              </p>
            )}
            {!read.loaded && !read.error && (
              <p role="status">Loading quotes…</p>
            )}
            {read.loaded && !values.other.hasLogged && (
              <p>No quotes logged yet.</p>
            )}
            <LiftedOfflineSourceQuotes {...values} />
          </>
        }
      />
      <CitationEditor
        request={request}
        source={source}
        canWrite={canWrite && !read.refused}
        onSourceChange={onSourceChange}
      />
      {tip && (
        <span
          role="tooltip"
          className="not-available-tip"
          style={{ left: tip.left, top: tip.top }}
        >
          {tip.reason}
        </span>
      )}
    </div>
  );
}

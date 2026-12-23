/** Offline-only values for the r14 status and logged quotes lifts. */
import type { LibrarySource } from "@research-video/contracts";
import { shownLocation } from "../quote-location.ts";
import { addedDay } from "../source-row-data.ts";
import type { QuoteItem } from "../typed-quote-model.ts";
import type { LiftedOfflineSourceQuotesProps } from "./offline-source-quotes.generated.tsx";
import type { LiftedSourceStatusProps } from "./source-status.generated.tsx";
import { liftedCode as quoteCode } from "./offline-source-quotes-code.generated.ts";
import { liftedCode as statusCode } from "./source-status-code.generated.ts";

const quoteDesign = quoteCode();
const statusDesign = statusCode();

function matches(source: LibrarySource, item: QuoteItem): boolean {
  return (
    source.kind === "offline" &&
    item.kind === "quote" &&
    item.projectId === source.projectId &&
    item.sourceId === source.id
  );
}

/** A verified receipt can bridge a delayed list read; the caller retires it once read catches up. */
export function offlineQuoteRows(
  source: LibrarySource,
  rows: readonly QuoteItem[],
  receipt?: QuoteItem,
): QuoteItem[] {
  const byId = new Map<string, QuoteItem>();
  for (const item of receipt ? [receipt, ...rows] : rows) {
    if (!matches(source, item)) continue;
    const seen = byId.get(item.id);
    if (!seen || seen.version <= item.version) byId.set(item.id, item);
  }
  return [...byId.values()].sort(
    (a, b) =>
      Date.parse(b.createdAt) - Date.parse(a.createdAt) ||
      b.id.localeCompare(a.id),
  );
}

export function pendingOfflineQuoteFocus(
  source: LibrarySource,
  receipt?: QuoteItem,
): string | undefined {
  return receipt && matches(source, receipt) ? receipt.id : undefined;
}

export function offlineQuoteAttribution(item: QuoteItem): string {
  const who = item.content.speaker?.trim();
  const role = item.content.speakerTitle?.trim();
  return who ? `— ${who}${role ? `, ${role}` : ""}` : "No quoted person";
}

export function offlineSourceStatusValues(
  source: LibrarySource,
  canWrite: boolean,
  onType: () => void,
): LiftedSourceStatusProps | null {
  if (source.kind !== "offline") return null;
  return {
    other: {
      pill: "Typed · no media",
      pillStyle: statusDesign.pillStyle(
        "border:1px solid #2f4a38;background:#1a2a21;color:#9ed6b4",
      ),
      body: "There’s no page or file to open. Type each quote from it here.",
      canType: canWrite,
      failed: false,
      typeLabel: "Type a quote",
    },
    oRetry: undefined,
    oRetryNote: "",
    oTyped: canWrite ? onType : undefined,
  };
}

export function offlineQuoteControlReason(
  refused: boolean,
  canWrite: boolean,
  edit: boolean,
): string | undefined {
  if (refused) return "Quote access was refused for this source.";
  if (edit && !canWrite)
    return "Read-only — you cannot edit quotes in this project.";
  return undefined;
}

export type OfflineQuoteValuesOptions = {
  refused?: boolean | undefined;
  canWrite: boolean;
  currentUserId?: string;
  receipt?: QuoteItem;
  /** Resolve names from real project membership, never guess from the source author. */
  authorName?: (id: string) => string | undefined;
  onEdit?: (item: QuoteItem) => void;
  onLibrary?: (item: QuoteItem) => void;
};

export function offlineSourceQuoteValues(
  source: LibrarySource,
  rows: readonly QuoteItem[],
  options: OfflineQuoteValuesOptions,
): LiftedOfflineSourceQuotesProps {
  const quotes = offlineQuoteRows(source, rows, options.receipt);
  return {
    other: {
      hasLogged: quotes.length > 0,
      loggedHead: `Logged on this page (${quotes.length})`,
      logged: quotes.map((item) => {
        const who = item.content.speaker?.trim();
        const text = item.content.text;
        const excerpt = text.length > 80 ? text.slice(0, 80) + "…" : text;
        return {
          id: item.id,
          text,
          // The catalog has no short item codes (the design's "Q-0012") yet,
          // so the code is left out rather than showing the record's UUID.
          meta: [
            shownLocation(item.content.location),
            options.authorName?.(item.createdBy),
            addedDay(item.createdAt),
          ]
            .filter(Boolean)
            .join(" · "),
          aria: `Logged quote ${item.id}: ${excerpt}`,
          reading: true,
          editing: false,
          whoText: offlineQuoteAttribution(item),
          whoStyle: quoteDesign.whoStyle({ who }),
          style: quoteDesign.rowStyle(
            { mine: { [item.id]: item.createdBy === options.currentUserId } },
            item,
          ),
          editLabel: who ? "Edit quoted person" : "Add quoted person",
          edit:
            !offlineQuoteControlReason(
              !!options.refused,
              options.canWrite,
              true,
            ) && options.onEdit
              ? () => options.onEdit?.(item)
              : undefined,
          lib:
            !offlineQuoteControlReason(
              !!options.refused,
              options.canWrite,
              false,
            ) && options.onLibrary
              ? () => options.onLibrary?.(item)
              : undefined,
        };
      }),
    },
    // The existing versioned quote editor is used instead of prototype inline mutations.
    qeWho: "",
    qeRole: "",
    qeSetWho: undefined,
    qeSetRole: undefined,
    qeKey: undefined,
    qeSave: undefined,
    qeCancel: undefined,
  };
}

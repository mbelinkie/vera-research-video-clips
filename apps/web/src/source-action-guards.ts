import type {
  LibraryEntry,
  LibraryItem,
  LibrarySource,
} from "@research-video/contracts";

/** Person edits require the selected source and a current write grant. */
export function canEditLibraryQuote(
  canWrite: boolean,
  item: LibraryEntry,
  source: LibrarySource | undefined,
): boolean {
  return (
    canWrite &&
    item.kind === "quote" &&
    source !== undefined &&
    source.id === item.sourceId &&
    source.projectId === item.projectId
  );
}

type Quote = Extract<LibraryItem, { kind: "quote" }>;

/** Do not edit a stale, absent or differently scoped card from a retained list. */
export function currentArticlePersonQuote(
  canWrite: boolean,
  source: LibrarySource,
  quotes: readonly Quote[],
  clicked: Quote,
): Quote | undefined {
  if (
    source.kind !== "web_page" ||
    !canEditLibraryQuote(canWrite, clicked, source)
  )
    return undefined;
  return quotes.find(
    (quote) =>
      quote.id === clicked.id &&
      quote.version === clicked.version &&
      canEditLibraryQuote(canWrite, quote, source),
  );
}

/** Client-side admission; the catalog API remains authoritative. */
export function canChangeHidden(
  scope: {
    projectId: string;
    canHide: boolean;
    active: boolean;
    visible: boolean;
  },
  source: { projectId: string },
  busy: boolean,
): boolean {
  return (
    scope.canHide &&
    scope.active &&
    scope.visible &&
    source.projectId === scope.projectId &&
    !busy
  );
}

export function verifyHiddenReceipt<T extends { hidden?: boolean | undefined }>(
  saved: T,
  hidden: boolean,
): T {
  if ((saved.hidden === true) !== hidden) {
    throw new Error(
      "Source visibility response did not match the requested change.",
    );
  }
  return saved;
}

export function verifyDiscussionReceipt(
  expectedId: string,
  receipt: { id: string },
): void {
  if (receipt.id !== expectedId) {
    throw new Error("Comment response did not match the submitted reply.");
  }
}

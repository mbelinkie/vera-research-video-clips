/** Values for the lifted r14 "Type a quote" panel (RS-DF-16, #259). */
import type { LibrarySource } from "@research-video/contracts";
import { pageLocation, shownLocation } from "../quote-location.ts";
import { sourceTitle } from "../research-catalog.tsx";
import {
  emptyTypedQuoteDraft,
  type QuoteItem,
  type TypedQuoteDraft,
} from "../typed-quote-model.ts";
import type { LiftedTypeQuotePanelProps } from "./type-quote-panel.generated.tsx";
import { liftedCode } from "./type-quote-panel-code.generated.ts";

const design = liftedCode();

export type TypeQuoteLocationKind = "Page" | "Section" | "Paragraph" | "Other";

/** The panel's draft, field for field as the design's `TQ0`. */
export type TypeQuoteDraft = {
  text: string;
  who: string;
  role: string;
  locKind: TypeQuoteLocationKind;
  loc: string;
  topics: string;
  note: string;
  bad: boolean;
  receipt: string;
};

export function emptyTypeQuote(receipt = ""): TypeQuoteDraft {
  return {
    text: "",
    who: "",
    role: "",
    locKind: "Page",
    loc: "",
    topics: "",
    note: "",
    bad: false,
    receipt,
  };
}

/** The stored location, as the Add dialog's typed quote stores it. */
export function typedLocation(kind: TypeQuoteLocationKind, value: string) {
  if (!value.trim()) return "";
  return kind === "Page" ? pageLocation(value) : `${kind}: ${value}`;
}

/** The quote request draft; the text is kept exactly as typed. */
export function typeQuoteRequestDraft(draft: TypeQuoteDraft): TypedQuoteDraft {
  return {
    ...emptyTypedQuoteDraft(),
    text: draft.text,
    speaker: draft.who,
    speakerTitle: draft.role,
    page: typedLocation(draft.locKind, draft.loc),
    topics: draft.topics
      .split(",")
      .map((topic) => topic.trim())
      .filter(Boolean),
    note: draft.note.trim(),
  };
}

/**
 * The receipt after a typed Add's Save and add another. The design names the
 * new quote's short code ("Q-0012"); the catalog has none yet, so the receipt
 * says "your quote" rather than showing the record's UUID.
 */
export function addAnotherReceipt(item: QuoteItem): string {
  const location = shownLocation(item.content.location)?.trim();
  return `Source added with your quote${location ? `, ${location}` : ""}. Type the next quote.`;
}

/** The receipt after the panel's own Save and add another (design `rc`). */
export function nextQuoteReceipt(
  source: LibrarySource,
  item: QuoteItem,
): string {
  const title = sourceTitle(source);
  const short = title.length > 48 ? `${title.slice(0, 47)}…` : title;
  const location = shownLocation(item.content.location)?.trim();
  return `Logged your quote to “${short}”${location ? `, ${location}` : ""}. Type the next quote.`;
}

/** Start the next quote on the same source, keeping only the entry defaults. */
export function nextTypeQuoteDraft(
  source: LibrarySource,
  item: QuoteItem,
  previous: TypeQuoteDraft,
): TypeQuoteDraft {
  return {
    ...emptyTypeQuote(nextQuoteReceipt(source, item)),
    locKind: previous.locKind,
    topics: previous.topics,
  };
}

function sourceSub(source: LibrarySource, currentUserId?: string) {
  const { bibliography: b } = source;
  return [
    b.publication?.value,
    b.authors?.value?.join(", "),
    b.publisher?.value,
    b.date?.value,
    currentUserId && source.addedBy === currentUserId
      ? "typed by you"
      : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
}

export type TypeQuotePanelOptions = {
  source: LibrarySource;
  draft: TypeQuoteDraft;
  busy: boolean;
  canWrite: boolean;
  /** A failed save, shown where the design shows the field's help. */
  error?: string | undefined;
  currentUserId?: string | undefined;
  pictureName?: string | undefined;
  picturePending?: boolean;
  pendingMore?: boolean | undefined;
  onPicture?(): void;
  onDraft(next: TypeQuoteDraft): void;
  onSave(more: boolean): void;
  onClose(): void;
};

export function typeQuotePanelValues(
  options: TypeQuotePanelOptions,
): LiftedTypeQuotePanelProps {
  const { source, draft: T, busy, canWrite, error } = options;
  const ok = canWrite && !busy && (options.picturePending || !!T.text.trim());
  const url = source.bibliography.url?.value ?? "";
  type Field = Exclude<keyof TypeQuoteDraft, "bad" | "receipt">;
  const set =
    (key: Field) =>
    (event: { target: { value: string } }): void => {
      if (busy || !canWrite || options.picturePending) return;
      options.onDraft({
        ...T,
        [key]: event.target.value,
        bad: key === "text" ? false : T.bad,
        receipt: key === "text" ? "" : T.receipt,
      } as TypeQuoteDraft);
    };
  return {
    tqOpen: true,
    tqClose: () => options.onClose(),
    tq: {
      title: sourceTitle(source),
      sub: sourceSub(source, options.currentUserId),
      url,
      hasUrl: !!url,
    },
    tqText: T.text,
    tqWho: T.who,
    tqRole: T.role,
    tqLoc: T.loc,
    tqLocKind: T.locKind,
    tqLocPh: design.LOC_PH[T.locKind],
    tqTopics: T.topics,
    tqNote: T.note,
    tqSet: {
      text: set("text"),
      who: set("who"),
      role: set("role"),
      loc: set("loc"),
      locKind: set("locKind"),
      topics: set("topics"),
      note: set("note"),
    },
    tqTextBad: T.bad ? "true" : "false",
    tqTextBorder: design.tqTextBorder(T),
    // A failed save uses the design's invalid help style, not a new element.
    tqTextHelp: error ?? design.tqTextHelp(T),
    tqTextHelpStyle: design.tqTextHelpStyle(error ? { bad: true } : T),
    tqTogglePic: canWrite && !busy ? options.onPicture : undefined,
    tqPicLabel: design.tqPicLabel({ pic: !!options.pictureName }),
    tqPicNote: options.pictureName
      ? `${options.pictureName} attached`
      : design.tqPicNote({ pic: false }),
    tqHasReceipt: !!T.receipt || !!options.picturePending,
    tqReceipt: options.picturePending
      ? `Quote saved. ${options.pictureName ? "Retry the picture" : "Continue without the picture"} with ${options.pendingMore ? "Save and add another" : "Save"}.`
      : T.receipt,
    tqOff: !ok,
    tqSaveStyle: design.tqSaveStyle(ok),
    tqMoreStyle: design.tqMoreStyle(ok),
    tqSave: () => options.onSave(false),
    tqSaveMore: () => options.onSave(true),
  };
}

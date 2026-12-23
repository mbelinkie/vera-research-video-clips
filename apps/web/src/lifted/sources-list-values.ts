/**
 * The lifted Sources list's template values (RS-DF-11, #254), made from the
 * catalog's state with the design's own style code
 * (sources-list-code.generated.ts). The design builds the same values in its
 * render (r14 lines 557–587); the labels follow its text exactly.
 */
import type { ChangeEvent } from "react";

import type { LibrarySource, SourceKind } from "@research-video/contracts";
import type { LiftedSourcesListProps } from "./sources-list.generated.tsx";
import { liftedCode } from "./sources-list-code.generated.ts";

const code = liftedCode() as unknown as {
  sHeadStyle(): string;
  showHiddenStyle(showHidden: boolean): string;
};

type OfflineSubtype = "book" | "print_article";

/** The design's Kind options, and PDF where a project has one, as catalog kinds (offline ones by subtype). */
const designKinds: Record<
  string,
  { kind: SourceKind; subtype?: OfflineSubtype }
> = {
  YouTube: { kind: "youtube" },
  "Web page": { kind: "web_page" },
  Image: { kind: "image" },
  Audio: { kind: "audio" },
  PDF: { kind: "pdf" },
  Article: { kind: "offline", subtype: "print_article" },
  Book: { kind: "offline", subtype: "book" },
};

/** The catalog query for a Kind option; "any" filters nothing. */
export function kindQuery(sk: string): {
  kind?: SourceKind;
  subtype?: OfflineSubtype;
} {
  return designKinds[sk] ?? {};
}

/** Article and Book share the offline kind; keep the subtype the option names. */
export function matchesKind(source: LibrarySource, sk: string) {
  const subtype = designKinds[sk]?.subtype;
  return (
    !subtype ||
    ("subtype" in source.details && source.details.subtype === subtype)
  );
}

type Counts = {
  /** Rows the list shows now. */
  shown: number;
  /** Sources in Sources (not hidden). */
  visible: number;
  hidden: number;
  /** A Kind, Search or Topic filter narrows the list. */
  filtered: boolean;
  /** Listing hidden sources (only while there are some). */
  showHidden: boolean;
};

/** Why + Add source is off for a Viewer (#816). */
export const ADD_NEEDS_ROLE =
  "Adding a source needs a Researcher, Editor or Producer role.";

/** The design's sShownLabel. */
export function shownLabel({
  shown,
  visible,
  hidden,
  filtered,
  showHidden,
}: Counts) {
  if (showHidden && hidden > 0)
    return filtered
      ? `Showing ${shown} of ${hidden} hidden`
      : `${hidden}${hidden === 1 ? " hidden source" : " hidden sources"}`;
  return filtered
    ? `Showing ${shown} of ${visible} sources`
    : `${visible} sources`;
}

/** The design's short(t, n). */
function short(text: string, length: number) {
  return text.length > length
    ? `${text.slice(0, text.lastIndexOf(" ", length))}…`
    : text;
}

/** The note the design shows after Hide (hidden) or Show in Sources. */
export function hideNote(title: string, hidden: boolean) {
  const name = `“${short(title, 60)}”`;
  return hidden
    ? `${name} is hidden from Sources. Its Library items stay in Library.`
    : `${name} is back in Sources.`;
}

export function liftedSourcesListValues(
  state: Counts & {
    sk: string;
    /** The project has a PDF. The design's Kind menu has no option for one. */
    hasPdf?: boolean;
    note: string;
    canUndo: boolean;
    wide: boolean;
    onKind(sk: string): void;
    onToggleHidden(): void;
    onAdd(): void;
    onUndo(): void;
  },
): Omit<LiftedSourcesListProps, "sourceRows" | "sListRef"> {
  const listingHidden = state.showHidden && state.hidden > 0;
  return {
    sk: state.sk,
    hasPdf: state.hasPdf ?? false,
    setSKind: (event: ChangeEvent<HTMLSelectElement>) =>
      state.onKind(event.target.value),
    sShownLabel: shownLabel(state),
    hasHidden: state.hidden > 0,
    showHiddenAttr: listingHidden ? "true" : "false",
    showHiddenLabel: listingHidden
      ? "← Back to Sources"
      : `Show hidden (${state.hidden})`,
    showHiddenStyle: code.showHiddenStyle(listingHidden),
    toggleHidden: state.onToggleHidden,
    openAdd: state.onAdd,
    sWide: state.wide,
    sHeadStyle: code.sHeadStyle(),
    hasNote: Boolean(state.note),
    note: state.note,
    hasUndo: state.canUndo,
    undoHide: state.onUndo,
  };
}

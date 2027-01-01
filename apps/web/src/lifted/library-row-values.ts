/**
 * The lifted Library row's template values (RS-DF-19, #262), made from a real
 * Library item with the design's own code (library-row-code.generated.ts). The
 * design builds the same values in its `rows` (r14 line 505).
 */
import type { ComponentProps } from "react";
import type { LibraryEntry, LibraryPageEntry } from "@research-video/contracts";

import { libraryImportMark } from "../library-import-mark.ts";
import { addedDay } from "../source-row-data.ts";
import { liftedCode as liftedPageCode } from "./library-page-thumb-code.generated.ts";
import { liftedCode } from "./library-row-code.generated.ts";
import type { LiftedThumb } from "./sources-row-values.ts";

type DesignCode = {
  famOf(kind: LibraryEntry["kind"]): string;
  thumb(
    family: string,
    label: string,
    pictures: { img?: string | undefined; poster?: string | undefined },
  ): LiftedThumb;
  textStyle(item: { k: LibraryEntry["kind"] }): string;
  peekStyle(low: boolean): string;
  rowStyle(isOpen: boolean): string;
};

const design = liftedCode() as unknown as DesignCode;
/** Pages r5 adds the Page kind to r14's Library (#808). */
const pages = liftedPageCode() as unknown as {
  KNAME: Record<LibraryEntry["kind"], string>;
  KPLURAL: Record<LibraryEntry["kind"], string>;
  box(_?: unknown): string;
};
/** One name for each kind, and the filter's plural. */
export const libraryKindName = pages.KNAME;
export const libraryKindPlural = pages.KPLURAL;

type Handler = NonNullable<ComponentProps<"div">["onClick"]>;

export type LiftedLibraryRowValues = {
  id: string;
  displayId: string;
  tab: number;
  open: "true" | "false";
  aria: string;
  click: Handler;
  enter: () => void;
  leave: () => void;
  style: string;
  t: LiftedThumb & { isPg: boolean };
  textStyle: string;
  text: string;
  hasWho: boolean;
  who: string;
  srcTitle: string;
  isNew: boolean;
  isHid: boolean;
  used: boolean;
  usedLabel: string;
  meta: string;
  hasCm: boolean;
  cmLabel: string;
  unread: boolean;
  unreadLabel: string;
  peekOn: boolean;
  peekStyle: string;
};

function clock(ms: number) {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

const counted = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;

/** A Page's groups and what each holds, in the Page's own order (r5 pageGroups). */
export function pageGroupsText({ content }: LibraryPageEntry) {
  return (
    content.groups
      .map(({ name, textRegions, boxes }) => {
        const held = [
          textRegions ? `${textRegions} text` : "",
          boxes ? counted(boxes, "box", "boxes") : "",
        ]
          .filter(Boolean)
          .join(", ");
        return `${name} — ${counted(textRegions + boxes, "region", "regions")}${held && ` (${held})`}`;
      })
      .join("; ") || "None. A Page is useful without groups."
  );
}

/** The row's main line, as the design writes it for each kind. */
export function libraryRowText(item: LibraryEntry) {
  switch (item.kind) {
    case "quote":
      return item.content.text;
    case "page": {
      const { groups, revision } = item.content;
      const line = groups.length
        ? `${counted(groups.length, "highlight group", "highlight groups")}: ${groups.map(({ name }) => name).join(", ")}`
        : "No highlight groups yet";
      return `${line} · revision ${revision}`;
    }
    case "still":
      return item.content.title ?? item.content.credit ?? "Still";
    default: {
      const { text, originalText, title, startMs, endMs } = item.content;
      const spoken = text ?? originalText;
      if (spoken) return `“${spoken}”`;
      return title ?? `${clock(startMs)}–${clock(endMs)}`;
    }
  }
}

export function liftedLibraryRowValues(
  item: LibraryEntry,
  options: {
    sourceTitle: string;
    /** Who logged it, as the row says it: "you" for the signed-in member. */
    loggedBy: string;
    importerName?: string | undefined;
    /** The still's picture or the clip's poster, once loaded. */
    picture?: string | undefined;
    /** Preserve hover/focus intent while a viewport-gated picture loads. */
    allowPendingPeek?: boolean;
    fresh?: boolean;
    open: boolean;
    focusable: boolean;
    peek: boolean;
    /** One of the last two rows: the preview opens upward. */
    low: boolean;
    onOpen: Handler;
    onPeek: (on: boolean) => void;
  },
): LiftedLibraryRowValues {
  const mark = libraryImportMark(item, options.importerName);
  const kindName = libraryKindName[item.kind];
  const text = libraryRowText(item);
  const quote = item.kind === "quote" ? item.content : undefined;
  const thumb = design.thumb(design.famOf(item.kind), kindName, {
    img: item.kind === "still" ? options.picture : undefined,
    poster: item.kind === "clip" ? options.picture : undefined,
  });
  const peekable = item.kind === "still" && !!options.picture;
  return {
    // The catalog has no short item codes (the design's "Q-0011") yet.
    id: item.id,
    displayId: "",
    tab: options.focusable ? 0 : -1,
    open: options.open ? "true" : "false",
    aria: `${kindName}. ${text}. From ${options.sourceTitle}.${mark ? " " + mark.aria : ""}`,
    click: options.onOpen,
    enter: () => {
      if (
        item.kind === "still" &&
        (peekable || options.allowPendingPeek) &&
        !options.peek
      )
        options.onPeek(true);
    },
    leave: () => {
      if (options.peek) options.onPeek(false);
    },
    // Real catalog metadata may be one unbroken token. Preserve the design's
    // grid and normal wrapping, but keep arbitrary text within its row.
    style: design.rowStyle(options.open) + ";overflow-wrap:anywhere",
    t: {
      ...thumb,
      ...(item.kind === "page"
        ? { isDoc: false, isPg: true, box: pages.box() }
        : { isPg: false }),
    },
    textStyle: design.textStyle({ k: item.kind }),
    text,
    // A role can be recorded without a name.
    hasWho: !!(quote?.speaker || quote?.speakerTitle),
    who: [quote?.speaker, quote?.speakerTitle].filter(Boolean).join(", "),
    srcTitle: options.sourceTitle,
    // New is a scoped live arrival, not a durable unread state.
    // Authoring uses and item comments are not in the catalog yet.
    isNew: !!options.fresh,
    isHid: item.hidden === true,
    used: false,
    usedLabel: "",
    meta:
      mark?.card ??
      [options.loggedBy, addedDay(item.createdAt)].filter(Boolean).join(" · "),
    hasCm: false,
    cmLabel: "",
    unread: false,
    unreadLabel: "",
    peekOn: peekable && options.peek,
    peekStyle: design.peekStyle(options.low),
  };
}

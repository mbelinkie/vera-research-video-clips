/**
 * The lifted Library toolbar's template values (RS-DF-19b, #262): rows 1–2 of
 * r14's Library frame, made from the catalog's filters with the design's own
 * code (library-view-code.generated.ts). The design builds the same values in
 * its render (r14 lines 493–501 and 607–623); the labels follow its text.
 *
 * Live: All, Mine (the catalog's logger filter, as the signed-in member),
 * Kind, Search, the count line, the chips and Show all. Not available yet:
 * New (no unread data) and Sort (the catalog lists newest first only).
 * Hidden items and the Hide note are later slices.
 */
import type { ChangeEvent } from "react";

import type { LiftedLibraryViewProps } from "./library-view.generated.tsx";
import { liftedCode } from "./library-view-code.generated.ts";

const code = liftedCode() as unknown as {
  KPLURAL: Record<string, string>;
  actStyle(index: number, on: boolean): string;
  libHiddenStyle(state: { libHidden: boolean }): string;
};

/** The catalog's Library filters ("" filters nothing). */
export type LibraryFilters = {
  kind: string;
  topic: string;
  query: string;
  logger: string;
};

export type LibraryViewState = {
  /** The filters the list shows now. */
  filters: LibraryFilters;
  /** The Search box's text, before the debounce applies it. */
  searchText: string;
  /** The signed-in member; Mine needs it. */
  userId?: string | undefined;
  /** A logger's member name, for another logger's chip. */
  loggerName(id: string): string;
  /** Items in the Library, and items matching the filters, once counted. */
  total?: number | undefined;
  matched?: number | undefined;
  onSearch(text: string): void;
  /** `fromChip`: a chip went away, so focus moves to Search (r14). */
  onFilter(patch: Partial<LibraryFilters>, fromChip?: boolean): void;
  /** All and Show all: the default view. */
  onReset(): void;
  onClearSearch(): void;
};

/** The design's shownLabel; never a false number while counting. */
export function libraryShownLabel({
  filtered,
  total,
  matched,
}: {
  filtered: boolean;
  total?: number | undefined;
  matched?: number | undefined;
}) {
  if (total === undefined || (filtered && matched === undefined))
    return "Counting items…";
  return filtered
    ? `Showing ${matched} of ${total} items`
    : `All ${total} items`;
}

/** Selectors of the toolbar controls that are not wired yet. */
export function notAvailableControls(state: Pick<LibraryViewState, "userId">) {
  return [
    '[data-f="act-new"]',
    ...(state.userId ? [] : ['[data-f="act-mine"]']),
    '[data-f="sort"]',
  ];
}

export function liftedLibraryViewValues(
  state: LibraryViewState,
): Omit<LiftedLibraryViewProps, "libraryBody"> {
  const { filters, userId } = state;
  const mine = !!userId && filters.logger === userId;
  const anyFilter = !!(
    filters.query ||
    filters.kind ||
    filters.logger ||
    filters.topic
  );
  const chips: LiftedLibraryViewProps["chips"][number][] = [];
  if (mine)
    chips.push({
      label: "Mine",
      aria: "Remove activity filter",
      clear: () => state.onFilter({ logger: "" }, true),
    });
  if (filters.kind)
    chips.push({
      label: `Kind: ${code.KPLURAL[filters.kind] ?? filters.kind}`,
      aria: "Remove kind filter",
      clear: () => state.onFilter({ kind: "" }, true),
    });
  if (filters.query)
    chips.push({
      label: `“${filters.query}”`,
      aria: "Clear search",
      clear: state.onClearSearch,
    });
  // Topic and another member's Logger filter have no control in r14; their
  // chips follow the design's chip and clear the same way.
  if (filters.topic)
    chips.push({
      label: `Topic: ${filters.topic}`,
      aria: "Remove topic filter",
      clear: () => state.onFilter({ topic: "" }, true),
    });
  if (filters.logger && !mine)
    chips.push({
      label: `Logged by ${state.loggerName(filters.logger)}`,
      aria: "Remove logger filter",
      clear: () => state.onFilter({ logger: "" }, true),
    });

  const acts = (
    [
      ["all", "All", !anyFilter, state.onReset],
      // New needs unread data the catalog does not have (Not available yet).
      ["new", "New", false, () => undefined],
      [
        "mine",
        "Mine",
        mine,
        () => {
          if (userId) state.onFilter({ logger: mine ? "" : userId });
        },
      ],
    ] as const
  ).map(([key, label, on, click], index) => ({
    key: `act-${key}`,
    label,
    on: on ? ("true" as const) : ("false" as const),
    click,
    style: code.actStyle(index, on),
  }));

  return {
    acts,
    lk: filters.kind || "any",
    setKind: (event: ChangeEvent<HTMLSelectElement>) =>
      state.onFilter({
        kind: event.target.value === "any" ? "" : event.target.value,
      }),
    // The catalog lists newest first only (Not available yet).
    ls: "new",
    setSort: () => undefined,
    lq: state.searchText,
    setQ: (event: ChangeEvent<HTMLInputElement>) =>
      state.onSearch(event.target.value),
    shownLabel: libraryShownLabel({
      filtered: anyFilter,
      total: state.total,
      matched: state.matched,
    }),
    hasHiddenItems: false,
    libHiddenLabel: "",
    libHiddenAttr: "false",
    toggleLibHidden: () => undefined,
    libHiddenStyle: code.libHiddenStyle({ libHidden: false }),
    chips,
    hasLibNote: false,
    libNote: "",
    hasLibUndo: false,
    libUndo: () => undefined,
    anyFilter,
    resetAll: state.onReset,
  };
}

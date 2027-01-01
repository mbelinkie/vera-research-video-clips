/**
 * The lifted Library toolbar's template values (RS-DF-19b, #262): rows 1–2 of
 * r14's Library frame, made from the catalog's filters with the design's own
 * code (library-view-code.generated.ts). The design builds the same values in
 * its render (r14 lines 493–501 and 607–623); the labels follow its text.
 *
 * Live: All, Mine (the catalog's logger filter, as the signed-in member),
 * Kind, Search, the count line, the chips, Show all, Show hidden and the
 * Hide note with its Undo (RS-DF-19d), global server Sort and New since the
 * preceding Library visit.
 */
import { LibrarySortSchema, type LibrarySort } from "@research-video/contracts";
import type { ChangeEvent } from "react";

import type { LiftedLibraryViewProps } from "./library-view.generated.tsx";
import { libraryKindPlural } from "./library-row-values.ts";
import { liftedCode } from "./library-view-code.generated.ts";

const code = liftedCode() as unknown as {
  actStyle(index: number, on: boolean): string;
  libHiddenStyle(state: { libHidden: boolean }): string;
};

/** The catalog's Library filters ("" filters nothing). */
export type LibraryFilters = {
  kind: string;
  topic: string;
  query: string;
  logger: string;
  exportStatus?: string;
  /** null = first visit, an explicitly empty New view. */
  updatedSince?: string | null | undefined;
};

export type LibraryViewState = {
  /** The filters the list shows now. */
  filters: LibraryFilters;
  /** The Search box's text, before the debounce applies it. */
  searchText: string;
  previousSeenAt?: string | null | undefined;
  onNewUnavailable?(): void;
  sort: LibrarySort;
  onSort(sort: LibrarySort): void;
  /** The signed-in member; Mine needs it. */
  userId?: string | undefined;
  /** A logger's member name, for another logger's chip. */
  loggerName(id: string): string;
  /**
   * Shown items in the Library, and items matching the filters, once
   * counted. While Show hidden is on, `matched` counts the hidden items
   * the filters match.
   */
  importedCount?: number | undefined;
  onClearImported?(): void;
  total?: number | undefined;
  matched?: number | undefined;
  /** Hidden items in the Library, once counted (r14 Show hidden (N)). */
  hiddenCount?: number | undefined;
  /** Show hidden is on: the list holds hidden items only. */
  showHidden?: boolean | undefined;
  /** `fromChip`: the Hidden items chip went away, so focus moves to Search. */
  onShowHidden?(on: boolean, fromChip?: boolean): void;
  /** The note after Hide or Unhide (r14 libNote), and Hide's Undo. */
  note?: string | undefined;
  onUndo?: (() => void) | undefined;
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
  hidden = false,
}: {
  filtered: boolean;
  total?: number | undefined;
  matched?: number | undefined;
  hidden?: boolean;
}) {
  if (hidden)
    return matched === undefined
      ? "Counting items…"
      : `${matched} hidden item${matched === 1 ? "" : "s"}`;
  if (total === undefined || (filtered && matched === undefined))
    return "Counting items…";
  return filtered
    ? `Showing ${matched} of ${total} items`
    : `All ${total} items`;
}

/** Refuse by actual prerequisite rather than implying every control is deferred. */
export function libraryUnavailableReason(
  control: "mine" | "menu" | "delete" | "edit",
  canWrite: boolean,
): string {
  if (control === "mine") return "Sign in to filter by your own items.";
  if (!canWrite)
    return "Read-only — you cannot change Library items in this project.";
  return control === "delete"
    ? "A saved page can’t be deleted. You can hide it."
    : "This Library action is unavailable for the selected item.";
}

/** Selectors of the toolbar controls that are not wired yet. */
export function notAvailableControls(state: Pick<LibraryViewState, "userId">) {
  return state.userId ? [] : ['[data-f="act-mine"]'];
}

export function liftedLibraryViewValues(
  state: LibraryViewState,
): Omit<LiftedLibraryViewProps, "libraryBody" | "arrivals" | "importEntry"> {
  const { filters, userId } = state;
  const mine = !!userId && filters.logger === userId;
  const fresh = filters.updatedSince !== undefined;
  const filtered =
    state.importedCount !== undefined ||
    fresh ||
    !!(
      filters.query ||
      filters.kind ||
      filters.logger ||
      filters.topic ||
      filters.exportStatus
    );
  const showHidden = !!state.showHidden;
  const anyFilter = filtered || showHidden;
  const chips: LiftedLibraryViewProps["chips"][number][] = [];
  if (state.importedCount !== undefined)
    chips.push({
      label: `Imported just now (${state.importedCount})`,
      aria: "Remove imported just now filter",
      clear: () => state.onClearImported?.(),
    });
  if (showHidden)
    chips.push({
      label: "Hidden items",
      aria: "Leave hidden items",
      clear: () => state.onShowHidden?.(false, true),
    });
  if (fresh)
    chips.push({
      label: "New",
      aria: "Remove New filter",
      clear: () => state.onFilter({ updatedSince: undefined }, true),
    });
  if (mine)
    chips.push({
      label: "Mine",
      aria: "Remove activity filter",
      clear: () => state.onFilter({ logger: "" }, true),
    });
  if (filters.kind)
    chips.push({
      label: `Kind: ${Object.entries(libraryKindPlural).find(([kind]) => kind === filters.kind)?.[1] ?? filters.kind}`,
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
  if (filters.exportStatus)
    chips.push({
      label: `Export: ${filters.exportStatus.replaceAll("_", " ")}`,
      aria: "Remove export status filter",
      clear: () => state.onFilter({ exportStatus: "" }, true),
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
      [
        "new",
        "New",
        fresh,
        () => {
          if (fresh) state.onFilter({ updatedSince: undefined });
          else if (state.previousSeenAt !== undefined)
            state.onFilter({ updatedSince: state.previousSeenAt });
          else state.onNewUnavailable?.();
        },
      ],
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
    ls: state.sort,
    setSort: (event: ChangeEvent<HTMLSelectElement>) => {
      const sort = LibrarySortSchema.safeParse(event.target.value);
      if (sort.success) state.onSort(sort.data);
    },
    lq: state.searchText,
    setQ: (event: ChangeEvent<HTMLInputElement>) =>
      state.onSearch(event.target.value),
    shownLabel: libraryShownLabel({
      filtered,
      total: state.total,
      matched: state.matched,
      hidden: showHidden,
    }),
    // Show hidden appears while the Library has hidden items (r14).
    hasHiddenItems: showHidden || !!state.hiddenCount,
    libHiddenLabel: showHidden
      ? "← Back to Library"
      : `Show hidden (${state.hiddenCount ?? 0})`,
    libHiddenAttr: showHidden ? "true" : "false",
    toggleLibHidden: () => state.onShowHidden?.(!showHidden),
    libHiddenStyle: code.libHiddenStyle({ libHidden: showHidden }),
    chips,
    hasLibNote: !!state.note,
    libNote: state.note ?? "",
    hasLibUndo: !!state.note && !!state.onUndo,
    libUndo: () => state.onUndo?.(),
    anyFilter,
    resetAll: state.onReset,
  };
}

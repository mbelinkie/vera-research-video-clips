import { describe, expect, it, vi } from "vitest";

import {
  libraryShownLabel,
  libraryUnavailableReason,
  liftedLibraryViewValues,
  notAvailableControls,
  type LibraryViewState,
} from "./library-view-values.ts";

function state(patch: Partial<LibraryViewState> = {}): LibraryViewState {
  return {
    filters: { kind: "", topic: "", query: "", logger: "" },
    searchText: "",
    sort: "new",
    onSort: vi.fn(),
    userId: "me",
    loggerName: () => "Jun Park",
    total: 16,
    matched: 16,
    onSearch: vi.fn(),
    onFilter: vi.fn(),
    onReset: vi.fn(),
    onClearSearch: vi.fn(),
    ...patch,
  };
}

const click = undefined as never;

describe("Library toolbar values (r14 rows 1–2)", () => {
  it("counts an export status as an active filter and clears it through its chip", () => {
    const onFilter = vi.fn();
    const values = liftedLibraryViewValues(
      state({
        filters: {
          kind: "",
          topic: "",
          query: "",
          logger: "",
          exportStatus: "not_requested",
        },
        matched: 2,
        onFilter,
      }),
    );
    expect(values.anyFilter).toBe(true);
    expect(values.shownLabel).toBe("Showing 2 of 16 items");
    expect(values.chips[0]?.label).toBe("Export: not requested");
    values.chips[0]?.clear?.(click);
    expect(onFilter).toHaveBeenCalledWith({ exportStatus: "" }, true);
  });

  it("counts like the design: all items, or shown of all", () => {
    expect(libraryShownLabel({ filtered: false, total: 16, matched: 16 })).toBe(
      "All 16 items",
    );
    expect(libraryShownLabel({ filtered: true, total: 16, matched: 3 })).toBe(
      "Showing 3 of 16 items",
    );
    // Never a false number while a count is still loading.
    expect(libraryShownLabel({ filtered: true, total: 16 })).toBe(
      "Counting items…",
    );
    expect(libraryShownLabel({ filtered: false })).toBe("Counting items…");
  });

  it("is the default view with no filter: All pressed, no chips, no Show all", () => {
    const values = liftedLibraryViewValues(state());
    expect(values.acts.map((a) => [a.key, a.label, a.on])).toEqual([
      ["act-all", "All", "true"],
      ["act-new", "New", "false"],
      ["act-mine", "Mine", "false"],
    ]);
    expect(values.chips).toEqual([]);
    expect(values.anyFilter).toBe(false);
    expect(values.shownLabel).toBe("All 16 items");
    expect(values.lk).toBe("any");
    expect(values.ls).toBe("new");
    expect(values.acts[0]?.style).toContain("inset 0 -2px 0 #c49b50");
    expect(values.acts[1]?.style).toContain("border-left:1px solid #2f3540");
    // No hidden items and no note: neither Show hidden nor the note shows.
    expect(values.hasHiddenItems).toBe(false);
    expect(values.hasLibNote).toBe(false);
  });

  it("offers Show hidden with its count, and lists only hidden items when on (r14 libHidden)", () => {
    const off = liftedLibraryViewValues(state({ hiddenCount: 2 }));
    expect(off.hasHiddenItems).toBe(true);
    expect(off.libHiddenLabel).toBe("Show hidden (2)");
    expect(off.libHiddenAttr).toBe("false");
    expect(off.libHiddenStyle).toContain("border:1px solid #2f3540");
    const onShowHidden = vi.fn();
    liftedLibraryViewValues(
      state({ hiddenCount: 2, onShowHidden }),
    ).toggleLibHidden?.(click);
    expect(onShowHidden).toHaveBeenLastCalledWith(true);
    const on = liftedLibraryViewValues(
      state({ hiddenCount: 2, showHidden: true, matched: 2, onShowHidden }),
    );
    expect(on.libHiddenLabel).toBe("← Back to Library");
    expect(on.libHiddenAttr).toBe("true");
    expect(on.libHiddenStyle).toContain("border:1px solid #c49b50");
    expect(on.shownLabel).toBe("2 hidden items");
    expect(on.anyFilter).toBe(true);
    expect(on.acts[0]?.on).toBe("false");
    expect(on.chips.map((c) => [c.label, c.aria])).toEqual([
      ["Hidden items", "Leave hidden items"],
    ]);
    on.toggleLibHidden?.(click);
    expect(onShowHidden).toHaveBeenLastCalledWith(false);
    on.chips[0]?.clear?.(click);
    expect(onShowHidden).toHaveBeenLastCalledWith(false, true);
    expect(
      liftedLibraryViewValues(
        state({ hiddenCount: 1, showHidden: true, matched: 1 }),
      ).shownLabel,
    ).toBe("1 hidden item");
    expect(
      liftedLibraryViewValues(
        state({ hiddenCount: 1, showHidden: true, matched: undefined }),
      ).shownLabel,
    ).toBe("Counting items…");
  });

  it("shows the Hide note with Undo, or a note alone", () => {
    const onUndo = vi.fn();
    const hidden = liftedLibraryViewValues(
      state({
        note: "Quote hidden from Library and Authoring pickers.",
        onUndo,
      }),
    );
    expect(hidden.hasLibNote).toBe(true);
    expect(hidden.libNote).toBe(
      "Quote hidden from Library and Authoring pickers.",
    );
    expect(hidden.hasLibUndo).toBe(true);
    hidden.libUndo?.(click);
    expect(onUndo).toHaveBeenCalled();
    const back = liftedLibraryViewValues(
      state({ note: "Quote is back in Library." }),
    );
    expect(back.hasLibNote).toBe(true);
    expect(back.hasLibUndo).toBe(false);
  });

  it("labels the chips as the design does, with the app's Topic and Logger", () => {
    const values = liftedLibraryViewValues(
      state({
        filters: { kind: "clip", topic: "Canopy", query: "tree", logger: "me" },
        matched: 2,
      }),
    );
    expect(values.chips.map((c) => [c.label, c.aria])).toEqual([
      ["Mine", "Remove activity filter"],
      ["Kind: Clips", "Remove kind filter"],
      ["“tree”", "Clear search"],
      ["Topic: Canopy", "Remove topic filter"],
    ]);
    expect(values.anyFilter).toBe(true);
    expect(values.shownLabel).toBe("Showing 2 of 16 items");
    expect(values.acts.map((a) => a.on)).toEqual(["false", "false", "true"]);
    expect(values.lk).toBe("clip");
  });

  it("names the Page kind as Pages r5 does (#808)", () => {
    const values = liftedLibraryViewValues(
      state({ filters: { kind: "page", topic: "", query: "", logger: "" } }),
    );
    expect(values.chips.map((c) => c.label)).toEqual(["Kind: Pages"]);
    expect(values.lk).toBe("page");
  });

  it("names another logger's filter by the member", () => {
    const values = liftedLibraryViewValues(
      state({ filters: { kind: "", topic: "", query: "", logger: "u2" } }),
    );
    expect(values.chips.map((c) => c.label)).toEqual(["Logged by Jun Park"]);
    expect(values.acts[2]?.on).toBe("false");
  });

  it("wires the live controls to the catalog's filters", () => {
    const s = state({
      filters: { kind: "quote", topic: "Canopy", query: "tree", logger: "me" },
    });
    const values = liftedLibraryViewValues(s);
    values.setKind?.({ target: { value: "still" } } as never);
    expect(s.onFilter).toHaveBeenLastCalledWith({ kind: "still" });
    values.setKind?.({ target: { value: "any" } } as never);
    expect(s.onFilter).toHaveBeenLastCalledWith({ kind: "" });
    values.setQ?.({ target: { value: "shade" } } as never);
    expect(s.onSearch).toHaveBeenLastCalledWith("shade");
    values.acts[2]?.click?.(click);
    expect(s.onFilter).toHaveBeenLastCalledWith({ logger: "" });
    values.acts[0]?.click?.(click);
    expect(s.onReset).toHaveBeenCalledTimes(1);
    for (const chip of values.chips) chip.clear?.(click);
    expect(s.onFilter).toHaveBeenCalledWith({ logger: "" }, true);
    expect(s.onFilter).toHaveBeenCalledWith({ kind: "" }, true);
    expect(s.onFilter).toHaveBeenCalledWith({ topic: "" }, true);
    expect(s.onClearSearch).toHaveBeenCalledTimes(1);
    values.resetAll?.(click);
    expect(s.onReset).toHaveBeenCalledTimes(2);

    const off = state();
    liftedLibraryViewValues(off).acts[2]?.click?.(click);
    expect(off.onFilter).toHaveBeenLastCalledWith({ logger: "me" });
  });

  it("wires New and only the three valid server orders", () => {
    const s = state({
      sort: "old",
      previousSeenAt: "2026-12-18T10:00:00.000Z",
    });
    const values = liftedLibraryViewValues(s);
    values.acts[1]?.click?.(click);
    expect(s.onFilter).toHaveBeenCalledWith({ updatedSince: s.previousSeenAt });
    expect(s.onReset).not.toHaveBeenCalled();
    expect(values.ls).toBe("old");
    for (const value of ["src", "new", "old", "invalid"])
      values.setSort?.({ target: { value } } as never);
    expect(s.onSort).toHaveBeenCalledTimes(3);
    expect(s.onSort).toHaveBeenNthCalledWith(1, "src");
    expect(s.onSort).toHaveBeenNthCalledWith(2, "new");
    expect(s.onSort).toHaveBeenNthCalledWith(3, "old");
    expect(values.anyFilter).toBe(false);
    expect(notAvailableControls(s)).toEqual([]);
  });

  it("leaves Mine unwired when the signed-in member is unknown", () => {
    const s = state({ userId: undefined });
    liftedLibraryViewValues(s).acts[2]?.click?.(click);
    expect(s.onFilter).not.toHaveBeenCalled();
    expect(notAvailableControls(s)).toContain('[data-f="act-mine"]');
  });

  it("shows the typed search text before the debounce applies it", () => {
    const values = liftedLibraryViewValues(state({ searchText: "tre" }));
    expect(values.lq).toBe("tre");
  });
});

it("distinguishes unavailable account identity and role refusals", () => {
  expect(libraryUnavailableReason("mine", true)).toContain("Sign in");
  expect(libraryUnavailableReason("menu", false)).toContain("Read-only");
  expect(libraryUnavailableReason("delete", true)).toContain("saved page");
});

it("keeps first-visit New active with an empty cutoff and allows clearing it", () => {
  const s = state({ previousSeenAt: null });
  liftedLibraryViewValues(s).acts[1]?.click?.(click);
  expect(s.onFilter).toHaveBeenCalledWith({ updatedSince: null });
  const active = liftedLibraryViewValues(
    state({
      filters: { ...s.filters, updatedSince: null },
      previousSeenAt: null,
      matched: 0,
      onFilter: s.onFilter,
    }),
  );
  expect(active.acts[1]?.on).toBe("true");
  expect(active.shownLabel).toBe("Showing 0 of 16 items");
  active.acts[1]?.click?.(click);
  expect(s.onFilter).toHaveBeenLastCalledWith({ updatedSince: undefined });
  active.chips[0]?.clear?.(click);
  expect(s.onFilter).toHaveBeenLastCalledWith(
    { updatedSince: undefined },
    true,
  );
});

it("shows receipt count as a distinct filter with real matched total", () => {
  const onClearImported = vi.fn();
  const values = liftedLibraryViewValues(
    state({ importedCount: 4, matched: 3, onClearImported }),
  );
  expect(values.shownLabel).toBe("Showing 3 of 16 items");
  expect(values.anyFilter).toBe(true);
  expect(values.acts[0]?.on).toBe("false");
  expect(values.chips[0]?.label).toBe("Imported just now (4)");
  values.chips[0]?.clear?.(click);
  expect(onClearImported).toHaveBeenCalledOnce();
});

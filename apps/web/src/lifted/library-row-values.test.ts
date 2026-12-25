import type { LibraryItem, LibraryPageEntry } from "@research-video/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  liftedLibraryRowValues,
  libraryRowText,
  pageGroupsText,
} from "./library-row-values.ts";

const base = {
  id: "item-1",
  projectId: "p",
  sourceId: "s",
  createdBy: "u",
  version: 1,
  notes: "",
  topics: [],
  // Rows show the viewer's local day. 09:00 UTC is 13 Nov in every zone tested.
  createdAt: "2026-11-13T09:00:00.000Z",
  updatedAt: "2026-11-13T09:00:00.000Z",
};
const quote: Extract<LibraryItem, { kind: "quote" }> = {
  ...base,
  kind: "quote",
  content: {
    text: "A street tree is the cheapest air conditioner a city will ever buy, and the slowest to install.",
  },
};

const options = {
  sourceTitle: "Shade: A Civic History",
  loggedBy: "you",
  open: false,
  focusable: false,
  peek: false,
  low: false,
  onOpen: () => {},
  onPeek: () => {},
};

const savedPage: LibraryPageEntry = {
  ...base,
  kind: "page",
  content: {
    revision: 5,
    revisionHash: "sha256:" + "a".repeat(64),
    savedAt: "2026-11-21T10:40:00.000Z",
    confirmedAt: "2026-11-20T14:05:00.000Z",
    groups: [
      { name: "Revenue figures", textRegions: 2, boxes: 1 },
      { name: "Top comment", textRegions: 1, boxes: 0 },
    ],
  },
};

describe("Library row values", () => {
  it("draws a saved Page as Pages r5 does (#808)", () => {
    const row = liftedLibraryRowValues(savedPage, options);
    expect(row.t).toMatchObject({ label: "Page", isPg: true, isDoc: false });
    expect(row.t.box).toContain("background:#f4f2ec");
    expect(row.text).toBe(
      "2 highlight groups: Revenue figures, Top comment · revision 5",
    );
    expect(row.aria).toBe(`Page. ${row.text}. From Shade: A Civic History.`);
    expect(pageGroupsText(savedPage)).toBe(
      "Revenue figures — 3 regions (2 text, 1 box); Top comment — 1 region (1 text)",
    );
    const { content } = savedPage;
    const one = { name: "Table", textRegions: 0, boxes: 2 };
    const of = (groups: typeof content.groups) => ({
      ...savedPage,
      content: { ...content, groups },
    });
    expect(libraryRowText(of([one]))).toBe(
      "1 highlight group: Table · revision 5",
    );
    expect(pageGroupsText(of([one]))).toBe("Table — 2 regions (2 boxes)");
    expect(pageGroupsText(of([{ ...one, boxes: 0 }]))).toBe(
      "Table — 0 regions",
    );
    expect(libraryRowText(of([]))).toBe("No highlight groups yet · revision 5");
    expect(pageGroupsText(of([]))).toBe(
      "None. A Page is useful without groups.",
    );
    expect(liftedLibraryRowValues(quote, options).t.isPg).toBe(false);
  });

  it("fills the design's Q-0011 book quote row from a real item", () => {
    const row = liftedLibraryRowValues(quote, options);
    expect(row).toMatchObject({
      tab: -1,
      open: "false",
      text: quote.content.text,
      srcTitle: "Shade: A Civic History",
      meta: "you · 13 Nov",
      hasWho: false,
      peekOn: false,
      aria: `Quote. ${quote.content.text}. From Shade: A Civic History.`,
    });
    expect(row.t).toMatchObject({ label: "Quote", isQuote: true });
    expect(row.textStyle).toContain("Georgia");
    expect(row.style).toContain("background:transparent");
  });

  it("contains unbroken metadata without shortening the accessible content", () => {
    const speaker = "M".repeat(240);
    const row = liftedLibraryRowValues(
      { ...quote, content: { ...quote.content, speaker } },
      options,
    );
    expect(row.style).toContain("overflow-wrap:anywhere");
    expect(row.who).toBe(speaker);
    expect(row.text).toBe(quote.content.text);
  });

  it("exposes the real row identity without inventing a displayed short code", () => {
    const row = liftedLibraryRowValues(quote, { ...options, fresh: true });
    expect(row).toMatchObject({ id: quote.id, displayId: "", isNew: true });
    expect(liftedLibraryRowValues(quote, options).isNew).toBe(false);
  });

  it("marks a hidden item with the design's Hidden tag", () => {
    expect(liftedLibraryRowValues(quote, options).isHid).toBe(false);
    expect(
      liftedLibraryRowValues({ ...quote, hidden: true }, options).isHid,
    ).toBe(true);
  });

  it("marks the open row the way the design does", () => {
    const row = liftedLibraryRowValues(quote, {
      ...options,
      open: true,
      focusable: true,
    });
    expect(row).toMatchObject({ tab: 0, open: "true" });
    expect(row.style).toContain("inset 3px 0 0 #c49b50");
  });

  it("leaves the logger out until the member list names them", () => {
    const row = liftedLibraryRowValues(quote, { ...options, loggedBy: "" });
    expect(row.meta).toBe("13 Nov");
  });

  it("writes each kind's main line", () => {
    const timed = { ...base, content: { startMs: 62_000, endMs: 64_000 } };
    expect(
      libraryRowText({
        ...timed,
        kind: "clip",
        content: { ...timed.content, text: "We measured it." },
      } as LibraryItem),
    ).toBe("“We measured it.”");
    expect(
      libraryRowText({
        ...timed,
        kind: "audio",
        content: { ...timed.content, title: "Ambient audio" },
      } as LibraryItem),
    ).toBe("Ambient audio");
    expect(libraryRowText({ ...timed, kind: "clip" } as LibraryItem)).toBe(
      "1:02–1:04",
    );
    expect(
      libraryRowText({
        ...base,
        kind: "still",
        content: { credit: "Dana Ruiz" },
      } as LibraryItem),
    ).toBe("Dana Ruiz");
  });

  it("previews a still's picture on hover or focus, and only a still", () => {
    const onPeek = vi.fn();
    const still = {
      ...base,
      kind: "still",
      content: { title: "Thermal map" },
    } as LibraryItem;
    const row = liftedLibraryRowValues(still, {
      ...options,
      picture: "blob:thermal",
      onPeek,
    });
    expect(row.t).toMatchObject({ isImg: true, img: "blob:thermal" });
    row.enter();
    expect(onPeek).toHaveBeenCalledWith(true);
    const peeking = liftedLibraryRowValues(still, {
      ...options,
      picture: "blob:thermal",
      peek: true,
      low: true,
      onPeek,
    });
    expect(peeking.peekOn).toBe(true);
    expect(peeking.peekStyle).toContain("bottom:6px");
    peeking.leave();
    expect(onPeek).toHaveBeenLastCalledWith(false);

    const noPicture = liftedLibraryRowValues(still, { ...options, onPeek });
    expect(noPicture.t.isImgIcon).toBe(true);
    noPicture.enter();
    expect(onPeek).toHaveBeenCalledTimes(2);
    liftedLibraryRowValues(quote, { ...options, onPeek }).enter();
    expect(onPeek).toHaveBeenCalledTimes(2);
  });

  it("remembers still focus or hover while a lazy picture is pending", () => {
    const still = {
      ...base,
      kind: "still",
      content: { title: "Thermal map" },
    } as LibraryItem;
    const onPeek = vi.fn();
    const waiting = liftedLibraryRowValues(still, {
      ...options,
      allowPendingPeek: true,
      onPeek,
    });
    waiting.enter();
    expect(onPeek).toHaveBeenCalledWith(true);
    expect(waiting.peekOn).toBe(false);
    const loaded = liftedLibraryRowValues(still, {
      ...options,
      allowPendingPeek: true,
      onPeek,
      peek: true,
      picture: "blob:thermal",
    });
    expect(loaded.peekOn).toBe(true);
    for (const style of [loaded.t.box, waiting.t.box]) {
      expect(style).toContain("width:76px");
      expect(style).toContain("height:46px");
    }
    loaded.leave();
    expect(onPeek).toHaveBeenLastCalledWith(false);
    liftedLibraryRowValues(quote, {
      ...options,
      allowPendingPeek: true,
      onPeek,
    }).enter();
    expect(onPeek).toHaveBeenCalledTimes(2);
  });
});

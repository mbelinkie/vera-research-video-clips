import type {
  LibraryEntry,
  LibraryItem,
  LibrarySource,
} from "@research-video/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  detailNotAvailable,
  libraryItemMenuValues,
  liftedLibraryDetailValues,
  libraryDetailExportValues,
  type LibraryDetailState,
} from "./library-detail-values.ts";

const base = {
  id: "item-1",
  projectId: "p",
  sourceId: "s",
  createdBy: "u",
  version: 1,
  notes: "",
  topics: [],
  createdAt: "2026-11-19T09:00:00.000Z",
  updatedAt: "2026-11-19T09:00:00.000Z",
};
const clip: LibraryItem = {
  ...base,
  kind: "clip",
  content: {
    startMs: 74_600,
    endMs: 80_700,
    text: "The block with the tree canopy ran eleven degrees cooler than the block without it,",
  },
};
const quote: LibraryItem = {
  ...base,
  kind: "quote",
  content: {
    text: "Shade is infrastructure.",
    speaker: "Marisol Vega",
    speakerTitle: "block association organizer",
    location: "¶4",
  },
};
const still: LibraryItem = {
  ...base,
  kind: "still",
  notes: "Use for the July segment.",
  topics: ["Heat", "Maps"],
  content: {
    title: "Thermal map, Fairmount block, July.png",
    credit: "Dana Ruiz for Heat Island Weekly",
  },
};
const audio: LibraryItem = {
  ...base,
  kind: "audio",
  content: {
    startMs: 760_000,
    endMs: 787_000,
    text: "Heat doesn’t land evenly.",
  },
};
const video = {
  projectId: "p",
  id: "s",
  kind: "youtube",
  version: 1,
  bibliography: { title: { value: "Cooling cities", state: "confirmed" } },
  sourceIdentity: {
    schemaVersion: 1,
    provider: "youtube",
    providerMediaId: "M7lc1UVf-VE",
    canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
  },
  details: {},
} as unknown as LibrarySource;

function state(patch: Partial<LibraryDetailState> = {}): LibraryDetailState {
  return {
    item: clip,
    source: video,
    sourceTitle: "Cooling cities",
    loggedBy: "you",
    index: 0,
    count: 3,
    docked: true,
    playback: { state: "idle" },
    onClose: vi.fn(),
    onStep: vi.fn(),
    onOpenSource: vi.fn(),
    onCopy: vi.fn(),
    onPlay: vi.fn(),
    onPause: vi.fn(),
    ...patch,
  };
}

const click = undefined as never;

describe("Library detail values (r14 detail panel)", () => {
  it("wires person editing only when supplied for the quote", () => {
    const onEditPerson = vi.fn();
    liftedLibraryDetailValues(state({ item: quote, onEditPerson })).d.qpEdit?.(
      click,
    );
    expect(onEditPerson).toHaveBeenCalledTimes(1);
    liftedLibraryDetailValues(state({ item: clip, onEditPerson })).d.qpEdit?.(
      click,
    );
    liftedLibraryDetailValues(state({ item: quote })).d.qpEdit?.(click);
    expect(onEditPerson).toHaveBeenCalledTimes(1);
    expect(detailNotAvailable(true, true)).not.toContain('[data-f="qp-edit"]');
  });

  it("describes a saved Page and copies only its citation (#808)", () => {
    const savedPage: LibraryEntry = {
      ...base,
      kind: "page",
      content: {
        revision: 2,
        revisionHash: "sha256:" + "a".repeat(64),
        savedAt: "2026-11-21T09:00:00.000Z",
        confirmedAt: "2026-11-20T09:00:00.000Z",
        groups: [{ name: "Top comment", textRegions: 1, boxes: 0 }],
      },
    };
    const onCopy = vi.fn();
    const { d, menuAria } = liftedLibraryDetailValues(
      state({ item: savedPage, onCopy }),
    );
    expect(menuAria).toBe("Actions for this page");
    expect(d).toMatchObject({
      kindName: "Page",
      openLabel: "Open source",
      openAria: "Open source in Page picture",
      copyLabel: "Copy citation",
      hasPlayer: false,
      hasImg: false,
      isQuote: false,
    });
    expect(d.fields.slice(0, 3).map(({ k, v }) => [k, v])).toEqual([
      [
        "Picture",
        "Confirmed as the whole page, 20 Nov 2026. Regions are stored in this picture’s own coordinates.",
      ],
      [
        "Revision",
        "Revision 2 · saved 21 Nov 2026. Earlier revisions stay for existing uses.",
      ],
      ["Groups", "Top comment — 1 region (1 text)"],
    ]);
    (d.copy as () => void)();
    expect(onCopy).toHaveBeenCalledExactlyOnceWith("Cooling cities");
    expect(
      liftedLibraryDetailValues(state({ item: quote })).d.openAria,
    ).toBeUndefined();
  });

  it("refuses copy without a verified source and citation", () => {
    const onCopy = vi.fn();
    const onCopyRefused = vi.fn();
    for (const source of [
      undefined,
      { ...video, id: "other" },
      { ...video, projectId: "other" },
      { ...video, bibliography: {}, sourceIdentity: undefined },
    ]) {
      liftedLibraryDetailValues(
        state({ item: quote, source, onCopy, onCopyRefused }),
      ).d.copy?.(click);
    }
    expect(onCopy).not.toHaveBeenCalled();
    expect(onCopyRefused).toHaveBeenCalledTimes(4);
  });

  it("fills a clip's header, range fields and source card", () => {
    const values = liftedLibraryDetailValues(state());
    expect(values).toMatchObject({
      detailAria: "Library item detail",
      posLabel: "1 of 3",
      docked: true,
      fullDetail: false,
      noPrev: true,
      noNext: false,
      menuAria: "Actions for this clip",
      menuAttr: "false",
    });
    expect(values.d).toMatchObject({
      id: "Clip",
      kindName: "Clip",
      textShown:
        "“The block with the tree canopy ran eleven degrees cooler than the block without it,”",
      srcTitle: "Cooling cities",
      srcKind: "YouTube",
      srcSub: "youtube.com",
      openLabel: "Open source at 1:14.6",
      cantOpen: false,
      copyLabel: "Copy excerpt + citation",
      isQuote: false,
      hasImg: false,
      imgPlaceholder: false,
    });
    expect(values.d.fields.map(({ k, v }) => [k, v])).toEqual([
      ["In", "1:14.6"],
      ["Out", "1:20.7"],
      ["Duration", "6.1 s"],
      ["Logged by", "you · 19 Nov 2026"],
    ]);
    // The design's tag and button styles, copied from its code.
    expect(values.d.tagStyle).toContain("#6b98b5");
    expect(values.prevStyle).toContain("background:transparent");
    expect(values.nextStyle).toContain("cursor:pointer");
    expect(values.d.fields[0]?.vStyle).toContain("ui-monospace");
  });

  it.each([
    [9_960, 14_000, "0:10.0", "0:14.0"],
    [59_970, 65_000, "1:00.0", "1:05.0"],
    [119_980, 125_000, "2:00.0", "2:05.0"],
    [3_599_960, 3_605_000, "60:00.0", "1:00:05.0"],
    [9_949, 9_950, "0:09.9", "0:10.0"],
    [59_949, 59_950, "0:59.9", "1:00.0"],
    [9_960, 59_970, "0:10.0", "1:00.0"],
    [3_600_000, 3_601_250, "1:00:00.0", "1:00:01.3"],
    [7_199_960, 7_205_000, "2:00:00.0", "2:00:05.0"],
    [1_150, 2_000, "0:01.1", "0:02.0"],
  ] as const)(
    "formats detail %i–%i without changing the range",
    (startMs, endMs, start, end) => {
      const handlers = state({
        item: {
          ...base,
          kind: "clip",
          content: { startMs, endMs, text: "Boundary" },
        },
      });
      const d = liftedLibraryDetailValues(handlers).d;
      expect.soft(d.fields.map(({ k, v }) => [k, v]).slice(0, 3)).toEqual([
        ["In", start],
        ["Out", end],
        ["Duration", `${((endMs - startMs) / 1_000).toFixed(1)} s`],
      ]);
      expect
        .soft(d.pvPlayAria)
        .toBe(`Play this clip from In ${start} to Out ${end}`);
      expect.soft(d.pvTime).toBe(`${start} · Out ${end}`);
      d.pvPlay?.(click);
      expect(handlers.onPlay).toHaveBeenCalledWith(startMs, endMs);
      d.copy?.(click);
      expect
        .soft(handlers.onCopy)
        .toHaveBeenCalledWith(`“Boundary”\nCooling cities, ${start} – ${end}`);
      expect
        .soft(
          liftedLibraryDetailValues({
            ...handlers,
            playback: { state: "paused", ms: startMs },
          }).d.pvStatus,
        )
        .toBe(`Paused at ${start}. Play starts again from In.`);
      expect
        .soft(
          liftedLibraryDetailValues({
            ...handlers,
            playback: { state: "done" },
          }).d.pvStatus,
        )
        .toBe(`Stopped at Out (${end}). Play starts again from In.`);
    },
  );

  it("formats audio endpoints and citation without a lifted player", () => {
    const handlers = state({
      item: {
        ...base,
        kind: "audio",
        content: { startMs: 9_960, endMs: 59_970, text: "Boundary" },
      },
      playback: { state: "none" },
    });
    const d = liftedLibraryDetailValues(handlers).d;
    expect.soft(d.fields.map(({ k, v }) => [k, v]).slice(0, 2)).toEqual([
      ["In", "0:10.0"],
      ["Out", "1:00.0"],
    ]);
    expect(d.hasPlayer).toBe(false);
    d.copy?.(click);
    expect(handlers.onCopy).toHaveBeenCalledWith(
      "“Boundary”\nCooling cities, 0:10.0 – 1:00.0",
    );
  });

  it("plays a clip's saved range and reports where it stopped", () => {
    const idle = liftedLibraryDetailValues(state()).d;
    expect(idle).toMatchObject({
      hasPlayer: true,
      pvFilm: true,
      pvWave: false,
      pvIdle: true,
      pvPlaying: false,
      pvUnavail: false,
      pvPlayAria: "Play this clip from In 1:14.6 to Out 1:20.7",
      pvStatus: "",
    });
    const playing = liftedLibraryDetailValues(
      state({ playback: { state: "playing", ms: 77_650 } }),
    ).d;
    expect(playing).toMatchObject({
      pvIdle: false,
      pvPlaying: true,
      pvTime: "1:17.7 · Out 1:20.7",
    });
    expect(playing.pvBar).toMatch(/width:50(\.0+\d*)?%$/);
    expect(
      liftedLibraryDetailValues(
        state({ playback: { state: "paused", ms: 77_650 } }),
      ).d.pvStatus,
    ).toBe("Paused at 1:17.7. Play starts again from In.");
    expect(
      liftedLibraryDetailValues(state({ playback: { state: "done" } })).d
        .pvStatus,
    ).toBe("Stopped at Out (1:20.7). Play starts again from In.");
  });

  it("says when a clip cannot play, and keeps its range", () => {
    const d = liftedLibraryDetailValues(
      state({
        playback: { state: "unavailable", reason: "The video is private." },
      }),
    ).d;
    expect(d).toMatchObject({
      hasPlayer: true,
      pvUnavail: true,
      pvUnavailText: "The video is private.",
      pvIdle: false,
      pvPlaying: false,
      hasPvCaption: false,
    });
    expect(d.fields.map(({ k }) => k)).toContain("In");
  });

  it("leaves the lifted player out where today's player plays", () => {
    const d = liftedLibraryDetailValues(
      state({ item: audio, playback: { state: "none" } }),
    ).d;
    expect(d.hasPlayer).toBe(false);
    expect(d.textShown).toBe("“Heat doesn’t land evenly.”");
    expect(d.fields.map(({ k, v }) => [k, v])).toEqual([
      ["In", "12:40.0"],
      ["Out", "13:07.0"],
      ["Duration", "27.0 s"],
      ["Logged by", "you · 19 Nov 2026"],
    ]);
  });

  it("shows a quote with its location and quoted person", () => {
    const values = liftedLibraryDetailValues(
      state({ item: quote, playback: { state: "none" }, index: 2 }),
    );
    expect(values).toMatchObject({ noPrev: false, noNext: true });
    expect(values.d).toMatchObject({
      id: "Quote",
      textShown: "Shade is infrastructure.",
      isQuote: true,
      qpReading: true,
      qpText: "Marisol Vega, block association organizer",
      qpEditLabel: "Edit",
      copyLabel: "Copy quote + citation",
      hasPlayer: false,
    });
    expect(values.d.textStyle).toContain("Georgia");
    expect(values.d.fields.map(({ k, v }) => [k, v])).toEqual([
      ["Location", "¶4"],
      ["Logged by", "you · 19 Nov 2026"],
    ]);
    const nobody = liftedLibraryDetailValues(
      state({
        item: { ...quote, content: { text: "Unattributed." } } as LibraryItem,
        playback: { state: "none" },
      }),
    ).d;
    expect(nobody).toMatchObject({
      qpText: "None recorded",
      qpEditLabel: "Add quoted person",
    });
    // A role can be recorded without a name.
    expect(
      liftedLibraryDetailValues(
        state({
          item: {
            ...quote,
            content: { text: "Agreed.", speakerTitle: "Committee chair" },
          } as LibraryItem,
        }),
      ).d,
    ).toMatchObject({
      qpText: "Committee chair",
      qpEditLabel: "Edit",
      qpStyle: expect.not.stringContaining("italic"),
    });
    expect(nobody.qpStyle).toContain("font-style:italic");
  });

  it("copies a still's credit with one title", () => {
    const onCopy = vi.fn();
    const source = {
      ...video,
      kind: "image",
      bibliography: {
        title: { value: still.content.title, state: "confirmed" },
      },
    } as LibrarySource;
    liftedLibraryDetailValues(
      state({ item: still, source, sourceTitle: still.content.title!, onCopy }),
    ).d.copy?.(click);
    expect(onCopy).toHaveBeenCalledExactlyOnceWith(
      "Thermal map, Fairmount block, July.png, Photo: Dana Ruiz for Heat Island Weekly",
    );
  });

  it("copies a typed quote's source citation and location, and honors an override", () => {
    const onCopy = vi.fn();
    const source = {
      ...video,
      kind: "offline",
      bibliography: {
        title: { value: "Fixture article", state: "confirmed" },
        authors: { value: ["Dana Ruiz"], state: "confirmed" },
        publication: { value: "Heat Island Weekly", state: "confirmed" },
        date: { value: "2026-07-01", state: "confirmed" },
      },
      details: { subtype: "print_article" },
    } as LibrarySource;
    for (const citationOverride of [undefined, "Researcher's citation"]) {
      liftedLibraryDetailValues(
        state({
          item: {
            ...quote,
            content: {
              ...quote.content,
              location: "42",
              ...(citationOverride ? { citationOverride } : {}),
            },
          },
          source,
          sourceTitle: "Fixture article",
          onCopy,
        }),
      ).d.copy?.(click);
    }
    expect(onCopy.mock.calls).toEqual([
      [
        "Shade is infrastructure.\nDana Ruiz, “Fixture article”, Heat Island Weekly, 2026-07-01, p. 42",
      ],
      ["Shade is infrastructure.\nResearcher's citation, p. 42"],
    ]);
  });

  it("shows a still's picture, credit, topics and note", () => {
    const d = liftedLibraryDetailValues(
      state({
        item: still,
        playback: { state: "none" },
        picture: "blob:still",
        loggedBy: "Jun Park",
      }),
    ).d;
    expect(d).toMatchObject({
      id: "Still",
      hasImg: true,
      img: "blob:still",
      alt: "Thermal map, Fairmount block, July.png",
      imgPlaceholder: false,
      textShown: "Thermal map, Fairmount block, July.png",
      openLabel: "Open source",
    });
    expect(d.fields.map(({ k, v }) => [k, v])).toEqual([
      ["Credit", "Photo: Dana Ruiz for Heat Island Weekly"],
      ["Topics", "Heat, Maps"],
      ["Note", "Use for the July segment."],
      ["Logged by", "Jun Park · 19 Nov 2026"],
    ]);
    // Without its picture, the design's placeholder.
    expect(
      liftedLibraryDetailValues(
        state({ item: still, playback: { state: "none" } }),
      ).d,
    ).toMatchObject({ hasImg: false, imgPlaceholder: true });
  });

  it("closes, steps, opens the source and copies, but leaves unwired actions inert", () => {
    const handlers = state();
    const values = liftedLibraryDetailValues(handlers);
    values.closeDetail?.(click);
    expect(handlers.onClose).toHaveBeenCalled();
    values.next?.(click);
    expect(handlers.onStep).toHaveBeenCalledWith(1);
    values.prev?.(click);
    expect(handlers.onStep).toHaveBeenCalledWith(-1);
    values.d.openSrc?.(click);
    expect(handlers.onOpenSource).toHaveBeenCalled();
    values.d.copy?.(click);
    expect(handlers.onCopy).toHaveBeenCalledWith(
      "“The block with the tree canopy ran eleven degrees cooler than the block without it,”\nCooling cities, 1:14.6 – 1:20.7",
    );
    values.d.pvPlay?.(click);
    expect(handlers.onPlay).toHaveBeenCalledWith(74_600, 80_700);
    values.d.pvStop?.(click);
    expect(handlers.onPause).toHaveBeenCalled();

    // Without the right to hide, the ⋯ menu (Hide, Delete) and the quoted
    // person's Edit look as designed and do nothing.
    values.toggleMenu?.(click);
    values.d.qpEdit?.(click);
    expect(values.menuAttr).toBe("false");
    expect(detailNotAvailable(false)).toEqual([
      '[data-f="item-menu"]',
      '[data-f="qp-edit"]',
    ]);
    // The Owner and Producers open the menu; only Delete is not wired yet.
    expect(detailNotAvailable(true)).toEqual([
      '[data-f="mi-delete"]',
      '[data-f="qp-edit"]',
    ]);
  });

  it("opens the ⋯ menu with Hide, or Unhide for a hidden item (r14 menu)", () => {
    const menu = {
      open: true,
      canHide: true,
      onToggle: vi.fn(),
      onClose: vi.fn(),
      onHide: vi.fn(),
    };
    const shown = state({ menu });
    const values = liftedLibraryDetailValues(shown);
    expect(values.menuAttr).toBe("true");
    values.toggleMenu?.(click);
    expect(menu.onToggle).toHaveBeenCalled();
    const items = libraryItemMenuValues(shown);
    expect(items).toMatchObject({
      menuOpen: true,
      menuAria: "Actions for this clip",
      menuHideLabel: "Hide",
      menuHideSub: "From Library and Authoring pickers",
    });
    items.menuHide();
    expect(menu.onHide).toHaveBeenLastCalledWith(true);
    // Delete is not wired yet: a click does nothing.
    items.menuDelete();
    expect(menu.onClose).not.toHaveBeenCalled();
    expect(values.d.isHid).toBe(false);

    const hiddenClip = { ...clip, hidden: true };
    const hidden = state({ item: hiddenClip, menu });
    const unhide = libraryItemMenuValues(hidden);
    expect(unhide.menuHideLabel).toBe("Unhide");
    expect(unhide.menuHideSub).toBe("Back in Library and Authoring pickers");
    unhide.menuHide();
    expect(menu.onHide).toHaveBeenLastCalledWith(false);
    const d = liftedLibraryDetailValues(hidden).d;
    expect(d.isHid).toBe(true);
    expect(d.hidNote).toBe(
      "Hidden from the default Library view and from Authoring pickers.",
    );
    d.unhide?.(click);
    expect(menu.onHide).toHaveBeenLastCalledWith(false);

    // Without the right to hide, the menu never opens.
    const viewer = state({
      item: hiddenClip,
      menu: { ...menu, canHide: false },
    });
    expect(libraryItemMenuValues(viewer).menuOpen).toBe(false);
    expect(liftedLibraryDetailValues(viewer).menuAttr).toBe("false");
  });

  it("offers delete for every item a person may change, but not a saved page (#1058)", () => {
    const onDelete = vi.fn();
    const menu = {
      open: true,
      canHide: true,
      onToggle: vi.fn(),
      onClose: vi.fn(),
      onHide: vi.fn(),
      onDelete,
    };
    libraryItemMenuValues(state({ item: quote, menu })).menuDelete();
    libraryItemMenuValues(state({ item: clip, menu })).menuDelete();
    expect(onDelete).toHaveBeenCalledTimes(2);
    const page = { ...clip, kind: "page" } as unknown as LibraryEntry;
    libraryItemMenuValues(state({ item: page, menu })).menuDelete();
    libraryItemMenuValues(
      state({ item: quote, menu: { ...menu, canHide: false } }),
    ).menuDelete();
    expect(onDelete).toHaveBeenCalledTimes(2);
  });

  it("moves between menu items with the arrows and closes on Escape", () => {
    const menu = {
      open: true,
      canHide: true,
      onToggle: vi.fn(),
      onClose: vi.fn(),
      onHide: vi.fn(),
    };
    const { menuKey } = libraryItemMenuValues(state({ menu }));
    const hide = { focus: vi.fn() };
    const remove = { focus: vi.fn() };
    const list = { querySelectorAll: () => [hide, remove] };
    const press = (key: string, target: unknown) => {
      const event = {
        key,
        target,
        currentTarget: list,
        preventDefault: vi.fn(),
        stopPropagation: vi.fn(),
      };
      menuKey?.(event as never);
      return event;
    };
    expect(press("ArrowDown", hide).preventDefault).toHaveBeenCalled();
    expect(remove.focus).toHaveBeenCalled();
    press("ArrowUp", remove);
    expect(hide.focus).toHaveBeenCalled();
    const escape = press("Escape", hide);
    expect(escape.stopPropagation).toHaveBeenCalled();
    expect(menu.onClose).toHaveBeenCalled();
  });

  it("has a Back button instead of Close when the detail fills the frame", () => {
    expect(liftedLibraryDetailValues(state({ docked: false }))).toMatchObject({
      docked: false,
      fullDetail: true,
    });
  });

  it("never names a source it has not loaded", () => {
    const d = liftedLibraryDetailValues(
      state({ source: undefined, sourceTitle: "" }),
    ).d;
    expect(d).toMatchObject({ srcTitle: "", srcKind: "", srcSub: "" });
  });
});

describe("Library detail Export values", () => {
  const onToggle = vi.fn();
  const onPresetPicker = vi.fn();
  const onDestinationPicker = vi.fn();
  const onPreset = vi.fn();
  const onStart = vi.fn();
  const onCancel = vi.fn();
  const state = {
    open: false,
    pickingPreset: false,
    range: [74600, 80700] as [number, number],
    destination: "Configured local export location",
    presetKey: "default",
    presets: [
      { key: "default", label: "Project default" },
      { key: "editing", label: "Editing MP4" },
    ],
    unavailable: "",
    busy: false,
    canStart: false,
    status: "Waiting",
    onToggle,
    onDestinationPicker,
    onPresetPicker,
    onPreset,
    onStart,
    onCancel,
  };
  it("shows saved range and actual settings; collapsed and refused actions are inert", () => {
    const { d } = libraryDetailExportValues(state);
    expect(d.exSummary).toBe(
      "Project default · Configured local export location",
    );
    expect(d.exportRange).toBe("1:14.6 – 1:20.7 · 6.1 s");
    expect(d.exOpenAttr).toBe("false");
    expect(d.mediaStatus).toBe("Waiting");
    expect(d.exDestDisabled).toBe(true);
    d.exPickDest();
    d.exportStart();
    d.exPickPreset();
    d.exPresets[1]!.pick();
    expect(onStart).not.toHaveBeenCalled();
    expect(onDestinationPicker).not.toHaveBeenCalled();
    expect(onPresetPicker).not.toHaveBeenCalled();
    expect(onPreset).not.toHaveBeenCalled();
    d.exToggle();
    expect(onToggle).toHaveBeenCalledOnce();
  });
  it("opens the preset picker and invokes only permitted handlers", () => {
    const { d } = libraryDetailExportValues({
      ...state,
      open: true,
      pickingPreset: true,
      canStart: true,
    });
    expect(d.exSummary).toBe("");
    expect(d.exPresetPicking).toBe(true);
    expect(d.exDestDisabled).toBe(false);
    d.exPickDest();
    expect(d.exPresets.map((o) => o.on)).toEqual(["true", "false"]);
    d.exPresets[1]!.pick();
    d.exportStart();
    d.exportCancel();
    expect(onPreset).toHaveBeenCalledWith("editing");
    expect(onDestinationPicker).toHaveBeenCalledOnce();
    expect(onStart).toHaveBeenCalledOnce();
    expect(onCancel).toHaveBeenCalledOnce();
    const disabled = libraryDetailExportValues({
      ...state,
      open: true,
      pickingPreset: true,
      canStart: true,
      unavailable: "Read-only",
    }).d;
    expect(disabled.exStartDisabled).toBe(true);
    expect(disabled.exPresetDisabled).toBe(true);
  });

  it("keeps Change destination inert while busy, refused or without a picker", () => {
    onDestinationPicker.mockClear();
    for (const override of [
      { busy: true },
      { unavailable: "Read-only" },
      { onDestinationPicker: undefined },
    ]) {
      const { d } = libraryDetailExportValues({
        ...state,
        open: true,
        ...override,
      });
      expect(d.exDestDisabled).toBe(true);
      d.exPickDest();
    }
    expect(onDestinationPicker).not.toHaveBeenCalled();
  });
});

it("shows and copies an older quote's bare page number as a page (#806)", () => {
  const onCopy = vi.fn();
  const { d } = liftedLibraryDetailValues(
    state({
      item: {
        ...quote,
        content: { text: "Exact words.", location: "12" },
      } as LibraryItem,
      source: {
        id: quote.sourceId,
        projectId: quote.projectId,
        kind: "offline",
        version: 1,
        details: {},
        bibliography: {
          title: { value: "Fixture book", state: "confirmed" },
        },
      } as LibrarySource,
      onCopy,
    }),
  );
  expect(d.fields).toContainEqual(
    expect.objectContaining({ k: "Location", v: "p. 12" }),
  );
  d.copy?.({} as never);
  expect(onCopy).toHaveBeenCalledWith(
    expect.stringMatching(/^Exact words\.\n.*, p\. 12$/u),
  );
});

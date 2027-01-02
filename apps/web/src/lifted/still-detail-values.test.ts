import type { LibraryItem, LibrarySource } from "@research-video/contracts";
import { describe, expect, it, vi } from "vitest";

import {
  stillDetailValues,
  stillPictureForPath,
  type StillDetailState,
} from "./still-detail-values.ts";

const item: Extract<LibraryItem, { kind: "still" }> = {
  id: "still-1",
  projectId: "p",
  sourceId: "s",
  createdBy: "u",
  version: 1,
  notes: "Use on the map.",
  topics: ["Maps"],
  createdAt: "2026-11-19T09:00:00.000Z",
  updatedAt: "2026-11-19T09:00:00.000Z",
  kind: "still",
  content: { title: "Survey image.png", credit: "Survey team" },
};

const source = {
  id: "s",
  projectId: "p",
  kind: "image",
  version: 1,
  bibliography: { title: { value: "Survey", state: "confirmed" } },
  details: {},
} as LibrarySource;

function state(patch: Partial<StillDetailState> = {}): StillDetailState {
  return {
    item,
    source,
    sourceTitle: "Survey",
    loggedBy: "you",
    index: 1,
    count: 3,
    docked: true,
    asset: { status: "ready", url: "blob:current" },
    onClose: vi.fn(),
    onStep: vi.fn(),
    onOpenSource: vi.fn(),
    onCopy: vi.fn(),
    onPlay: vi.fn(),
    onPause: vi.fn(),
    ...patch,
  };
}

describe("still picture receipt", () => {
  it("does not use an old path or a receipt without a current request", () => {
    const previous = { path: "/a", url: "blob:previous" };
    expect(stillPictureForPath("/b", previous)).toEqual({ status: "loading" });
    expect(stillPictureForPath(undefined, previous)).toEqual({
      status: "loading",
    });
    expect(stillPictureForPath("/b", undefined)).toEqual({ status: "loading" });
  });

  it("distinguishes a completed unavailable image from a ready image", () => {
    expect(stillPictureForPath("/b", { path: "/b" })).toEqual({
      status: "missing",
    });
    expect(stillPictureForPath("/b", { path: "/b", url: "blob:b" })).toEqual({
      status: "ready",
      url: "blob:b",
    });
  });
});

describe("still detail values", () => {
  it("uses the catalog title, image, source and metadata without a player", () => {
    const { d } = stillDetailValues(state());
    expect(d).toMatchObject({
      id: "Still",
      hasImg: true,
      img: "blob:current",
      alt: "Survey image.png",
      imgPlaceholder: false,
      textShown: "Survey image.png",
      srcTitle: "Survey",
      hasPlayer: false,
      pvIdle: false,
      pvPlaying: false,
      isQuote: false,
    });
    expect(d.fields.map(({ k, v }) => [k, v])).toEqual([
      ["Credit", "Photo: Survey team"],
      ["Topics", "Maps"],
      ["Note", "Use on the map."],
      ["Logged by", "you · 19 Nov 2026"],
    ]);
  });

  it("describes the picture with the kept copy's alt text (r14 D.alt)", () => {
    expect(
      stillDetailValues(state({ altText: "Thermal map of the block" })).d.alt,
    ).toBe("Thermal map of the block");
    expect(stillDetailValues(state({ altText: "" })).d.alt).toBe(
      "Survey image.png",
    );
  });

  it("gives an image source its pixel size as the source line", () => {
    const sized = {
      ...source,
      details: { width: 2400, height: 1600 },
    } as LibrarySource;
    expect(stillDetailValues(state({ source: sized })).d.srcSub).toBe(
      "2400 × 1600",
    );
    // A web page keeps its publication line.
    const page = {
      ...source,
      kind: "web_page",
      bibliography: {
        title: { value: "Survey", state: "confirmed" },
        publication: { value: "Heat Island Weekly", state: "confirmed" },
      },
    } as LibrarySource;
    expect(stillDetailValues(state({ source: page })).d.srcSub).toBe(
      "Heat Island Weekly",
    );
  });

  it.each(["loading", "missing"] as const)(
    "shows the design placeholder for %s without an image URL",
    (status) => {
      expect(stillDetailValues(state({ asset: { status } })).d).toMatchObject({
        hasImg: false,
        img: "",
        imgPlaceholder: true,
      });
    },
  );

  it("preserves navigation and the existing source and copy actions", () => {
    const input = state({ docked: false });
    const values = stillDetailValues(input);
    expect(values).toMatchObject({
      docked: false,
      fullDetail: true,
      posLabel: "2 of 3",
    });
    const click = undefined as never;
    values.d.openSrc?.(click);
    expect(input.onOpenSource).toHaveBeenCalledOnce();
    values.d.copy?.(click);
    expect(input.onCopy).toHaveBeenCalledWith(
      "Survey image.png\nSurvey, Photo: Survey team",
    );
    values.prev?.(click);
    values.next?.(click);
    expect(input.onStep).toHaveBeenNthCalledWith(1, -1);
    expect(input.onStep).toHaveBeenNthCalledWith(2, 1);
    values.closeDetail?.(click);
    expect(input.onClose).toHaveBeenCalledOnce();
  });
});

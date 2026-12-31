import { expect, it, vi } from "vitest";
import {
  commitPdfPage,
  pdfReaderScale,
  pdfFitZoom,
  nextPdfZoom,
  pdfSkippedNote,
  pdfStripPage,
  pdfStripMarks,
  visiblePdfKeywords,
  wrapPdfMatch,
} from "./pdf-reader-controls.tsx";
import { indexPage } from "./pdf-search-index.ts";
import {
  firstPdfTextInView,
  localPdfRect,
  matchesForPdfPage,
  mergePdfMatches,
  pdfBoldInk,
  pdfInkClip,
  pdfMatchGeometry,
  pdfMatchScroll,
} from "./pdf-reader-geometry.ts";

it("commits physical page numbers, clamps the end and restores invalid drafts", () => {
  expect(commitPdfPage("250", 300, 1)).toBe(250);
  expect(commitPdfPage("999", 300, 5)).toBe(300);
  for (const text of ["", "0", "-1", "1.5", "3rd", "Infinity"])
    expect(commitPdfPage(text, 300, 12)).toBe(12);
});
it("wraps forward and backward through the whole match list", () => {
  expect(wrapPdfMatch(2, 1, 3)).toBe(0);
  expect(wrapPdfMatch(0, -1, 3)).toBe(2);
  expect(wrapPdfMatch(-1, 1, 3)).toBe(0);
  expect(wrapPdfMatch(0, 1, 0)).toBe(-1);
});
it("fits the physical width for ordinary, rotated and tall pages without changing numeric zoom", () => {
  expect(pdfReaderScale(600, 800, "fit", 500)).toBe(500 / 600);
  expect(pdfReaderScale(800, 600, "fit", 500)).toBe(500 / 800);
  expect(pdfReaderScale(600, 800, 1.5, 500)).toBe((760 * 1.5) / 800);
  expect(pdfReaderScale(600, 2400, 1.5, 500)).toBe((500 * 1.5) / 600);
});
it("steps zoom relative to the actual width-fit basis without a fake percentage", () => {
  expect(pdfFitZoom(600, 2400, 500)).toBe(1);
  const ordinary = pdfFitZoom(600, 800, 570);
  expect(ordinary).toBeCloseTo(1);
  expect(nextPdfZoom("fit", ordinary, -1)).toBe(0.75);
  expect(nextPdfZoom("fit", ordinary, 1)).toBe(1.25);
  expect(nextPdfZoom(2, ordinary, 1)).toBeUndefined();
  expect(nextPdfZoom("fit", undefined, -1)).toBeUndefined();
});

it("uses two measured lines before overflowing, reserves notes, promotes an active hidden chip", () => {
  const widths = Array(8).fill(90);
  expect(visiblePdfKeywords(560, widths, 65, [62, 110], 85, 6, -1)).toEqual([
    0, 1, 2, 3, 4, 5, 6, 7,
  ]);
  const many = Array(30).fill(90);
  const normal = visiblePdfKeywords(560, many, 65, [62, 110], 85, 6, -1);
  expect(normal.length).toBeLessThan(30);
  expect(normal).not.toContain(29);
  const promoted = visiblePdfKeywords(560, many, 65, [62, 110], 85, 6, 29);
  expect(promoted).toContain(29);
  expect(promoted.length).toBe(normal.length);
  expect(
    visiblePdfKeywords(360, widths, 65, [62, 110], 85, 6, -1).length,
  ).toBeLessThan(8);
});
it("reports skipped image-only and unavailable pages separately, including ranges", () => {
  expect(
    pdfSkippedNote({
      pages: [],
      noTextPages: [53, 54, 55],
      unavailablePages: [2],
    }),
  ).toEqual({
    label: "4 pages not searched",
    detail:
      "3 image-only pages not searched: 53–55; 1 unavailable page not searched: 2",
  });
  expect(
    pdfSkippedNote({ pages: [], noTextPages: [], unavailablePages: [] }),
  ).toBeUndefined();
});
it("looks up physical page-local matches and merges overlap without mutating search cursors", () => {
  const first = { page: 1, start: 0, end: 4 };
  const second = { page: 1, start: 2, end: 7 };
  const rotated = { page: 2, start: 3, end: 8 };
  expect(matchesForPdfPage([first, second, rotated], 2)).toEqual([rotated]);
  expect(matchesForPdfPage([first, second, rotated], 3)).toEqual([]);
  expect(mergePdfMatches([second, rotated, first, first])).toEqual([
    { page: 1, start: 0, end: 7 },
    rotated,
  ]);
  expect(first.end).toBe(4);
});
it("clips physical geometry and centers a match within only its scrolling pane", () => {
  expect(
    localPdfRect(
      { left: 100, top: 200, right: 500, bottom: 600 },
      { left: 90, top: 250, right: 140, bottom: 270 },
    ),
  ).toEqual({ left: 0, top: 50, width: 40, height: 20 });
  expect(pdfInkClip([{ left: 0, top: 50, width: 40, height: 20 }])).toBe(
    "M 0 50 h 40 v 20 h -40 Z",
  );
  expect(
    pdfMatchScroll(
      { left: 200, top: 500, width: 40, height: 20 },
      { left: -20, top: -100 },
      { left: 20, top: 100, width: 300, height: 200 },
    ),
  ).toEqual({ left: 70, top: 410 });
});
it("anchors a split-item match to verified original UTF-16 nodes, and refuses stale or missing nodes", () => {
  const page = indexPage(2, [
    { str: "A fin", hasEOL: false },
    { str: "ding.", hasEOL: true },
  ]);
  const nodes = ["A fin", "ding."].map((textContent) => ({
    nodeType: 3,
    textContent,
  }));
  const divs = nodes.map((firstChild) => ({
    firstChild,
    childNodes: [firstChild],
  })) as unknown as HTMLElement[];
  const setStart = vi.fn();
  const setEnd = vi.fn();
  const layer = {
    contains: (node: unknown) => divs.includes(node as HTMLElement),
    ownerDocument: {
      createRange: () => ({
        setStart,
        setEnd,
        getClientRects: () => [
          { left: 110, top: 220, right: 150, bottom: 230 },
        ],
      }),
    },
  } as unknown as HTMLElement;
  const wrapper = {
    getBoundingClientRect: () => ({
      left: 100,
      top: 200,
      right: 500,
      bottom: 600,
    }),
  } as unknown as HTMLElement;
  const get = pdfMatchGeometry(page, ["A fin", "ding."], divs, layer, wrapper);
  expect(get?.({ page: 2, start: 2, end: 9 })).toEqual([
    { left: 10, top: 20, width: 40, height: 10 },
    { left: 10, top: 20, width: 40, height: 10 },
  ]);
  expect(setStart.mock.calls).toEqual([
    [nodes[0], 2],
    [nodes[1], 0],
  ]);
  expect(setEnd.mock.calls).toEqual([
    [nodes[0], 5],
    [nodes[1], 4],
  ]);
  expect(
    pdfMatchGeometry(page, ["A fit", "ding."], divs, layer, wrapper),
  ).toBeUndefined();
  nodes[1]!.textContent = "stale";
  expect(get?.({ page: 2, start: 2, end: 9 })).toBeUndefined();
});

it("adds bold only where there are letters, whatever is behind them", () => {
  // One row of gray levels: the page, and the same page without its text.
  const row = (levels: number[]) => ({
    data: new Uint8ClampedArray(levels.flatMap((v) => [v, v, v, 255])),
    width: levels.length,
    height: 1,
  });
  const bold = (page: number[], paper: number[], shift = 1) => {
    const ink = pdfBoldInk(row(page), row(paper), shift);
    return page.map((level, i) => {
      const [dark, light] = [ink.darken, ink.lighten].map((data) =>
        data?.[i * 4 + 3] ? data[i * 4]! : undefined,
      );
      const darkened = level * ((dark ?? 255) / 255);
      return Math.round(255 - ((255 - darkened) * (255 - (light ?? 0))) / 255);
    });
  };
  const white = [255, 255, 255, 255, 255];
  expect(bold([255, 255, 0, 255, 255], white)).toEqual([255, 255, 0, 0, 255]);
  expect(bold([0, 0, 255, 0, 0], [0, 0, 0, 0, 0])).toEqual([0, 0, 255, 255, 0]);
  // Half a pixel at a time, as on an ordinary screen.
  expect(bold([255, 255, 0, 255, 255], white, 0.5)).toEqual([
    255, 255, 0, 128, 255,
  ]);
  // Black letters either side of the edge between gray and white.
  const edge = [115, 115, 115, 255, 255, 255, 255];
  expect(bold([115, 0, 115, 255, 0, 255, 255], edge)).toEqual([
    115, 0, 0, 255, 0, 0, 255,
  ]);
  expect(bold([115, 115, 0, 0, 255, 255, 255], edge)).toEqual([
    115, 115, 0, 0, 0, 255, 255,
  ]);
  // White letters on black beside black letters on white.
  expect(
    bold([0, 255, 0, 255, 0, 255, 255], [0, 0, 0, 255, 255, 255, 255]),
  ).toEqual([0, 255, 255, 255, 0, 0, 255]);
  // No letters: nothing to add.
  const none = pdfBoldInk(row(edge), row(edge), 1);
  expect(none.lighten).toBeUndefined();
});
it("adds no bold in the slice of a line where the background changes", () => {
  // Eight rows, so slices are two pixels wide. Gray stops inside the third.
  const raster = (levels: number[]) => ({
    data: new Uint8ClampedArray(
      Array.from({ length: 8 }, () =>
        levels.flatMap((v) => [v, v, v, 255]),
      ).flat(),
    ),
    width: levels.length,
    height: 8,
  });
  const paper = [115, 115, 115, 115, 115, 255, 255, 255, 255, 255];
  const page = [115, 0, 115, 115, 0, 255, 255, 0, 255, 255];
  const { darken, lighten } = pdfBoldInk(raster(page), raster(paper), 1);
  expect(lighten).toBeUndefined();
  expect(page.map((_, x) => Boolean(darken?.[x * 4 + 3]))).toEqual(
    page.map((_, x) => x === 2 || x === 8),
  );
});
it("bolds a scan's letters from its picture, and never thins dark ones", () => {
  const row = (levels: number[]) => ({
    data: new Uint8ClampedArray(levels.flatMap((v) => [v, v, v, 255])),
    width: levels.length,
    height: 1,
  });
  const scan = row([240, 240, 20, 240, 240]);
  const dark = pdfBoldInk(scan, scan, 1);
  expect(dark.lighten).toBeUndefined();
  expect(dark.darken?.[3 * 4 + 3]).toBe(255);
  expect(dark.darken?.[4 * 4 + 3]).toBe(0);
  const banner = row([10, 10, 240, 10, 10]);
  const light = pdfBoldInk(banner, banner, 1);
  expect(light.darken).toBeUndefined();
  expect(light.lighten?.[3 * 4 + 3]).toBe(255);
});
it("starts a keyboard selection at the first text in view by position, not by PDF text order", () => {
  // Ten-unit characters, twelve high: [text, left, top].
  const start = (
    lines: [string, number, number][],
    pane = { left: 0, top: 100, right: 400, bottom: 300 },
  ) => {
    const nodes = lines.map(([textContent, left, top]) => ({
      textContent,
      left,
      top,
    }));
    type Fake = (typeof nodes)[number];
    let next = 0;
    let node: Fake;
    let from = 0;
    let to = 0;
    const layer = {
      ownerDocument: {
        createTreeWalker: () => ({ nextNode: () => nodes[next++] ?? null }),
        createRange: () => ({
          setStart: (value: Fake, offset: number) => {
            node = value;
            from = offset;
          },
          setEnd: (_: Fake, offset: number) => (to = offset),
          getBoundingClientRect: () => ({
            left: node.left + from * 10,
            right: node.left + to * 10,
            top: node.top,
            bottom: node.top + 12,
            height: 12,
          }),
        }),
      },
    } as unknown as HTMLElement;
    const found = firstPdfTextInView(layer, pane);
    return found && [found.node.textContent, found.offset];
  };
  // A footer drawn first, a line cut by the top edge, then an indented line.
  expect(
    start([
      ["footer", 0, 280],
      ["above", 0, 20],
      ["cut", 0, 95],
      ["  indented", 40, 110],
      ["body", 0, 124],
    ]),
  ).toEqual(["  indented", 2]);
  // Two columns whose lines are not quite level.
  expect(
    start([
      ["right", 200, 110],
      ["left", 0, 113],
    ]),
  ).toEqual(["left", 0]);
  // Scrolled sideways: the first whole word in the pane.
  expect(
    start([["one two three", 0, 110]], {
      left: 25,
      top: 100,
      right: 400,
      bottom: 300,
    }),
  ).toEqual(["one two three", 4]);
  // Over a figure: the nearest text, not the top of the page.
  expect(
    start([
      ["title", 0, 0],
      [" ", 0, 150],
      ["caption", 0, 320],
    ]),
  ).toEqual(["caption", 0]);
  expect(start([])).toBeUndefined();
});

it("maps the full document strip independently of rail pagination and visible render window", () => {
  expect(pdfStripPage(-0.1, 300)).toBe(1);
  expect(pdfStripPage(0.5, 300)).toBe(151);
  expect(pdfStripPage(1, 300)).toBe(300);
  const marks = pdfStripMarks({
    total: 300,
    quotes: [1, 250],
    matches: [{ page: 250, start: 0, end: 4 }],
    unavailable: [9],
    imageOnly: [53],
    visible: [249, 250],
  });
  expect(marks).toHaveLength(300);
  expect(marks[249]).toEqual({
    page: 250,
    quote: true,
    match: true,
    unavailable: false,
    imageOnly: false,
    visible: true,
  });
  expect(marks[8]?.unavailable).toBe(true);
  expect(marks[52]?.imageOnly).toBe(true);
  expect(marks.filter((mark) => mark.visible).map((mark) => mark.page)).toEqual(
    [249, 250],
  );
});

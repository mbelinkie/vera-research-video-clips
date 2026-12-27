import { expect, it, vi } from "vitest";
import {
  commitPdfPage,
  pdfReaderScale,
  pdfFitZoom,
  nextPdfZoom,
  pdfSkippedNote,
  visiblePdfKeywords,
  wrapPdfMatch,
} from "./pdf-reader-controls.tsx";
import { indexPage } from "./pdf-search-index.ts";
import {
  firstPdfTextInView,
  localPdfRect,
  matchesForPdfPage,
  mergePdfMatches,
  pdfInkBlends,
  pdfInkClip,
  pdfInkRuns,
  pdfInkSlices,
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

it("thickens keyword letters by darkening or lightening, whichever the letters nearby are", () => {
  // Each part is so many slices of four columns, with a letter's stem in the
  // second column, over eight rows. The top and bottom rows are clear.
  const blends = (...parts: [number, number[], number[]][]) => {
    const columns = parts.flatMap(([slices, background, ink]) =>
      Array.from({ length: slices * 4 }, (_, i) => ({
        background,
        ink: i % 4 === 1 ? ink : background,
      })),
    );
    const pixels = Array.from({ length: 8 }, (_, row) =>
      columns.map(({ background, ink }) => [
        ...(row > 0 && row < 7 ? ink : background),
        255,
      ]),
    ).flat(2);
    return pdfInkBlends(pixels, columns.length, columns.length / 4).join(" ");
  };
  const white = [255, 255, 255];
  const black = [0, 0, 0];
  const gray = [180, 180, 180];
  const all = (blend: string, times: number) => Array(times).fill(blend);
  expect(blends([6, white, black])).toBe(all("multiply", 6).join(" "));
  expect(blends([6, black, white])).toBe(all("lighten", 6).join(" "));
  expect(blends([6, [20, 40, 90], [250, 240, 200]])).toBe(
    all("lighten", 6).join(" "),
  );
  expect(blends([6, [255, 255, 150], black])).toBe(all("darken", 6).join(" "));
  // The background changes partway along the phrase, or the letters do too.
  for (const [left, right] of [
    [12, 5],
    [5, 12],
    [6, 6],
  ] as const) {
    expect(blends([left, gray, black], [right, white, black])).toBe(
      [...all("darken", left), ...all("multiply", right)].join(" "),
    );
    expect(blends([left, black, white], [right, white, black])).toBe(
      [...all("lighten", left), ...all("multiply", right)].join(" "),
    );
  }
  expect(blends([1, black, white])).toBe("lighten");
});
it("cuts a keyword into slices along its line, and rejoins equal neighbours", () => {
  const line = { left: 10, top: 20, width: 100, height: 20 };
  expect(pdfInkSlices(line)).toEqual({ vertical: false, count: 20 });
  expect(pdfInkSlices({ ...line, width: 20, height: 100 })).toEqual({
    vertical: true,
    count: 20,
  });
  // Too short to tell which way it runs.
  expect(pdfInkSlices({ ...line, width: 15 }).count).toBe(1);
  expect(
    pdfInkRuns({ ...line, width: 80 }, false, [
      "darken",
      "darken",
      "multiply",
      "multiply",
    ]),
  ).toEqual([
    { blend: "darken", rect: { left: 10, top: 20, width: 40, height: 20 } },
    { blend: "multiply", rect: { left: 50, top: 20, width: 40, height: 20 } },
  ]);
  expect(pdfInkRuns(line, true, ["lighten", "lighten"])).toEqual([
    { blend: "lighten", rect: line },
  ]);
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

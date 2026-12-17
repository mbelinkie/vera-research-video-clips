import { expect, it, vi } from "vitest";
import {
  pdfQuoteFromSelection,
  readPdfSelection,
  updatePdfSelection,
  initialPdfSelection,
} from "./pdf-selection.ts";

const page = { left: 100, top: 200, right: 500, bottom: 600 };

it("retains exact text and normalizes clipped rectangles for each line at any zoom", () => {
  const text = "  Verbatim passage.\nSecond line.  ";
  const rects = [
    { left: 140, top: 240, right: 540, bottom: 260 },
    { left: 90, top: 280, right: 220, bottom: 300 },
  ];
  const zoom = ({ left, top, right, bottom }: typeof page) => ({
    left: left * 2 - 40,
    right: right * 2 - 40,
    top: top * 2 + 90,
    bottom: bottom * 2 + 90,
  });
  const result = pdfQuoteFromSelection(2, page, text, rects);
  expect(result).toEqual({
    text,
    highlight: {
      page: 2,
      rectangles: [
        { x: 0.1, y: 0.1, width: 0.9, height: 0.05 },
        { x: 0, y: 0.2, width: 0.3, height: 0.05 },
      ],
    },
  });
  expect(pdfQuoteFromSelection(2, zoom(page), text, rects.map(zoom))).toEqual(
    result,
  );
});

it("rejects selections without supported text or visible page geometry", () => {
  expect(pdfQuoteFromSelection(1, page, " \n ", [page])).toBeUndefined();
  expect(pdfQuoteFromSelection(1, page, "hello\0", [page])).toBeUndefined();
  expect(pdfQuoteFromSelection(0, page, "hello", [page])).toBeUndefined();
  expect(
    pdfQuoteFromSelection(1, page, "hello", [{ ...page, top: NaN }]),
  ).toBeUndefined();
  expect(
    pdfQuoteFromSelection(1, page, "hello", [
      { left: 1, top: 1, right: 5, bottom: 5 },
    ]),
  ).toBeUndefined();
  expect(
    pdfQuoteFromSelection(1, page, "hello", Array(201).fill(page)),
  ).toBeUndefined();
});

it("normalizes a non-square rotation-applied viewport independently on each axis", () => {
  const viewport = { left: 20, top: 30, right: 820, bottom: 430 };
  const selection = { left: 220, top: 130, right: 620, bottom: 170 };
  expect(
    pdfQuoteFromSelection(3, viewport, "Rotated page", [selection]),
  ).toEqual({
    text: "Rotated page",
    highlight: {
      page: 3,
      rectangles: [{ x: 0.25, y: 0.25, width: 0.5, height: 0.1 }],
    },
  });
});

it("clips partially selected text to the page without including off-page boxes", () => {
  const text = "partial";
  expect(
    pdfQuoteFromSelection(1, page, text, [
      { left: 90, top: 190, right: 120, bottom: 220 },
      { left: 510, top: 200, right: 530, bottom: 220 },
      { left: 450, top: 590, right: 520, bottom: 610 },
    ]),
  ).toEqual({
    text,
    highlight: {
      page: 1,
      rectangles: [
        { x: 0, y: 0, width: 0.05, height: 0.05 },
        { x: 0.875, y: 0.975, width: 0.125, height: 0.025 },
      ],
    },
  });
});

function fakeReader({
  anchorInside = true,
  focusInside = true,
  collapsed = false,
  rangeCount = 1,
  missing = false,
  missingAnchor = false,
  missingFocus = false,
  text = "  exact passage.  ",
  rects = [{ left: 140, top: 240, right: 540, bottom: 260 }],
} = {}) {
  const node = { textContent: "prefix" + text + "suffix" };
  const outside = {};
  const range = {
    startContainer: node,
    endContainer: node,
    startOffset: 6,
    endOffset: 6 + text.length,
    intersectsNode: vi.fn(() => true),
  };
  const selection = {
    anchorNode: missingAnchor ? null : anchorInside ? node : outside,
    focusNode: missingFocus ? null : focusInside ? node : outside,
    isCollapsed: collapsed,
    rangeCount,
    toString: vi.fn(() => text),
    getRangeAt: vi.fn(() => range),
  };
  const fragment = {
    setStart: vi.fn(),
    setEnd: vi.fn(),
    getClientRects: vi.fn(() => rects),
  };
  const document = {
    getSelection: vi.fn(() => (missing ? null : selection)),
    createTreeWalker: vi.fn(() => ({
      nextNode: vi.fn().mockReturnValueOnce(node).mockReturnValue(null),
    })),
    createRange: vi.fn(() => fragment),
  };
  const layer = {
    ownerDocument: document,
    contains: vi.fn((value: unknown) => value === node),
  };
  const wrapper = { getBoundingClientRect: vi.fn(() => page) };
  return {
    read: () =>
      readPdfSelection(
        2,
        wrapper as unknown as HTMLElement,
        layer as unknown as HTMLElement,
      ),
    selection,
    document,
    wrapper,
    fragment,
    node,
  };
}

it.each([
  { anchorInside: true, focusInside: false },
  { anchorInside: false, focusInside: true },
])(
  "rejects either outside endpoint before extracting text or geometry (%j)",
  (options) => {
    const reader = fakeReader(options);
    expect(reader.read()).toEqual({ kind: "outside" });
    expect(reader.selection.toString).not.toHaveBeenCalled();
    expect(reader.selection.getRangeAt).not.toHaveBeenCalled();
    expect(reader.document.createTreeWalker).not.toHaveBeenCalled();
    expect(reader.document.createRange).not.toHaveBeenCalled();
    expect(reader.wrapper.getBoundingClientRect).not.toHaveBeenCalled();
  },
);

it.each([
  { missing: true },
  { collapsed: true, focusInside: false },
  { rangeCount: 0, focusInside: false },
  { rangeCount: 2, focusInside: false },
  { anchorInside: false, focusInside: false },
  { missingAnchor: true },
  { missingFocus: true },
])(
  "does not report an attempted boundary crossing for an empty or unrelated selection (%j)",
  (options) => {
    const reader = fakeReader(options);
    expect(reader.read()).toEqual({ kind: "empty" });
    expect(reader.selection.toString).not.toHaveBeenCalled();
    expect(reader.document.createRange).not.toHaveBeenCalled();
    expect(reader.wrapper.getBoundingClientRect).not.toHaveBeenCalled();
  },
);

it.each([
  { text: " \n " },
  { text: "a".repeat(100_001) },
  { text: "hello\0" },
  { rects: [] },
  { rects: Array(201).fill(page) },
])(
  "does not misclassify unsupported same-layer text or geometry as outside",
  (options) => {
    expect(fakeReader(options).read()).toEqual({ kind: "empty" });
  },
);

it("reads exact untrimmed same-layer text and clipped fragment geometry", () => {
  const text = "  exact\npassage.  ";
  const reader = fakeReader({ text });
  expect(reader.read()).toEqual({
    kind: "valid",
    content: {
      text,
      highlight: {
        page: 2,
        rectangles: [{ x: 0.1, y: 0.1, width: 0.9, height: 0.05 }],
      },
    },
  });
  expect(reader.fragment.setStart).toHaveBeenCalledWith(reader.node, 6);
  expect(reader.fragment.setEnd).toHaveBeenCalledWith(
    reader.node,
    6 + text.length,
  );
});

it("clears loggable content on boundary rejection and clears the hint on valid recovery", () => {
  const valid = fakeReader().read();
  expect(valid.kind).toBe("valid");
  const selected = updatePdfSelection(initialPdfSelection, valid);
  expect(selected.content).toBeDefined();
  expect(selected.outside).toBe(false);
  const invalid = updatePdfSelection(selected, { kind: "outside" });
  expect(invalid).toEqual({ content: undefined, outside: true });
  expect(updatePdfSelection(invalid, { kind: "empty" })).toEqual(invalid);
  expect(updatePdfSelection(invalid, valid)).toEqual(selected);
});

it("clears old content on ordinary empty selections and resets both fields explicitly", () => {
  const selected = updatePdfSelection(initialPdfSelection, fakeReader().read());
  expect(updatePdfSelection(selected, { kind: "empty" })).toEqual(
    initialPdfSelection,
  );
  expect(updatePdfSelection(initialPdfSelection, { kind: "empty" })).toEqual(
    initialPdfSelection,
  );
  for (const state of [
    selected,
    updatePdfSelection(selected, { kind: "outside" }),
  ]) {
    expect(updatePdfSelection(state, { kind: "reset" })).toEqual(
      initialPdfSelection,
    );
  }
});

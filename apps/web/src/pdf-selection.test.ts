import { expect, it, vi } from "vitest";
import {
  pdfQuoteFromSelection,
  readPdfSelection,
  readPdfReaderSelection,
  pdfEarlierPageText,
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

it.each([{ text: " \n " }, { text: "hello\0" }, { rects: [] }])(
  "does not misclassify unsupported same-layer text or geometry as outside",
  (options) => {
    expect(fakeReader(options).read()).toEqual({ kind: "empty" });
  },
);

it("reports the text limit before reading geometry and permits exactly 100,000 characters", () => {
  const tooLong = fakeReader({ text: "a".repeat(100_001) });
  expect(tooLong.read()).toEqual({ kind: "too-long" });
  expect(tooLong.selection.getRangeAt).not.toHaveBeenCalled();
  expect(tooLong.document.createTreeWalker).not.toHaveBeenCalled();
  const text = " " + "a".repeat(99_998) + " ";
  const atLimit = fakeReader({ text }).read();
  expect(atLimit).toMatchObject({ kind: "valid", content: { text } });
});

it("reports the raw fragment limit and permits exactly 200 valid rectangles", () => {
  const outsidePage = { left: 1, top: 1, right: 5, bottom: 5 };
  const tooMany = fakeReader({
    rects: [...Array(200).fill(page), outsidePage],
  });
  expect(tooMany.read()).toEqual({ kind: "too-many-rectangles" });
  expect(tooMany.wrapper.getBoundingClientRect).not.toHaveBeenCalled();
  const atLimit = fakeReader({ rects: Array(200).fill(page) }).read();
  expect(atLimit.kind).toBe("valid");
  if (atLimit.kind === "valid")
    expect(atLimit.content.highlight.rectangles).toHaveLength(200);
});

it("counts fragments across selected text nodes", () => {
  const reader = fakeReader({ rects: Array(100).fill(page) });
  const nextNode = { textContent: "second" };
  reader.document.createTreeWalker.mockReturnValue({
    nextNode: vi
      .fn()
      .mockReturnValueOnce(reader.node)
      .mockReturnValueOnce(nextNode)
      .mockReturnValue(null),
  });
  reader.fragment.getClientRects
    .mockReturnValueOnce(Array(100).fill(page))
    .mockReturnValueOnce(Array(101).fill(page));
  expect(reader.read()).toEqual({ kind: "too-many-rectangles" });
  expect(reader.fragment.getClientRects).toHaveBeenCalledTimes(2);
});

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

it.each(["too-long", "too-many-rectangles"] as const)(
  "invalidates previous loggable content and retains %s until recovery",
  (kind) => {
    const valid = fakeReader().read();
    const selected = updatePdfSelection(initialPdfSelection, valid);
    expect(selected.content).toBeDefined();
    const rejected = updatePdfSelection(selected, { kind });
    expect(rejected).toEqual({
      content: undefined,
      outside: false,
      problem: kind,
    });
    expect(updatePdfSelection(rejected, { kind: "empty" })).toEqual(rejected);
    expect(updatePdfSelection(rejected, { kind: "reset" })).toEqual(
      initialPdfSelection,
    );
    expect(updatePdfSelection(rejected, valid)).toEqual(selected);
    const outside = updatePdfSelection(rejected, { kind: "outside" });
    expect(outside).toEqual({ content: undefined, outside: true });
    expect(updatePdfSelection(outside, { kind })).toEqual(rejected);
    const other = kind === "too-long" ? "too-many-rectangles" : "too-long";
    expect(updatePdfSelection(rejected, { kind: other })).toEqual({
      content: undefined,
      outside: false,
      problem: other,
    });
  },
);

it("keeps native line breaks from the earlier-page intersection only", () => {
  expect(pdfEarlierPageText("firstsecond", "first\nsecond\n\nnext page")).toBe(
    "first\nsecond",
  );
  expect(
    pdfEarlierPageText("part of a word", "part of a word\nnext page"),
  ).toBe("part of a word");
  expect(pdfEarlierPageText("not this", "different")).toBeUndefined();
});

it.each([false, true])(
  "resolves actual adjacent native endpoints in reading order (reverse=%s)",
  (reverse) => {
    const earlier = { textContent: "prefix ending" };
    const later = { textContent: "later page" };
    const clipped = {
      startContainer: earlier,
      startOffset: 7,
      endContainer: later,
      endOffset: 5,
      setEnd: vi.fn(),
      intersectsNode: (node: unknown) => node === earlier,
      toString: () => "ending",
    };
    const selection = {
      anchorNode: reverse ? later : earlier,
      focusNode: reverse ? earlier : later,
      isCollapsed: false,
      rangeCount: 1,
      toString: () => "ending\n\nlater",
      getRangeAt: () => ({ cloneRange: () => clipped }),
    };
    const fragment = {
      setStart: vi.fn(),
      setEnd: vi.fn(),
      getClientRects: () => [{ left: 140, top: 240, right: 200, bottom: 260 }],
    };
    const doc = {
      getSelection: () => selection,
      createTreeWalker: () => ({
        nextNode: vi.fn().mockReturnValueOnce(earlier).mockReturnValue(null),
      }),
      createRange: () => fragment,
    };
    const a = {
      ownerDocument: doc,
      childNodes: [earlier],
      contains: (node: unknown) => node === earlier,
    };
    const b = {
      ownerDocument: doc,
      childNodes: [later],
      contains: (node: unknown) => node === later,
    };
    const wrapper = (n: number, layer: typeof a) => ({
      dataset: { pdfPage: String(n) },
      querySelector: () => layer,
      getBoundingClientRect: () => page,
    });
    const reader = {
      ownerDocument: doc,
      querySelectorAll: () => [wrapper(7, a), wrapper(8, b)],
    } as unknown as HTMLElement;
    const result = readPdfReaderSelection(reader);
    expect(result).toMatchObject({
      kind: "cross-page",
      lastPage: 8,
      content: { text: "ending", highlight: { page: 7 } },
    });
    expect(clipped.setEnd).toHaveBeenCalledExactlyOnceWith(a, 1);
    expect(fragment.setStart).toHaveBeenCalledExactlyOnceWith(earlier, 7);
    const state = updatePdfSelection(initialPdfSelection, result);
    expect(state.lastPage).toBe(8);
    expect(updatePdfSelection(state, { kind: "empty" })).toEqual(
      initialPdfSelection,
    );
    expect(
      readPdfReaderSelection({
        ...reader,
        querySelectorAll: () => [wrapper(7, a), wrapper(9, b)],
      } as unknown as HTMLElement),
    ).toEqual({ kind: "outside" });
  },
);

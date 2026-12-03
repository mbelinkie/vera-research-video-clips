import { expect, it } from "vitest";
import { normalizePdfText, pdfQuoteFromSelection } from "./pdf-selection.ts";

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

it("normalizes ligatures and NUL characters in selected text like the PDF.js viewer", () => {
  expect(normalizePdfText("ﬁnal ﬁnding")).toBe("final finding");
  expect(normalizePdfText("oﬀice ﬃx\0")).toBe("office ffix");
});

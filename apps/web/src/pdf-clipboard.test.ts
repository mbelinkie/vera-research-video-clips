import { expect, it, vi } from "vitest";
import type { PdfQuoteRequest } from "@research-video/contracts";
import {
  copyPdfCitation,
  isPdfCopyShortcut,
  pdfCitationText,
} from "./pdf-clipboard.ts";
import {
  pdfQuoteRailSelection,
  pdfCrossPageIntentIsCurrent,
  type PdfCrossPageIntent,
  restorePdfQuoteDraft,
} from "./pdf-quote-rail-model.ts";

const selection: PdfQuoteRequest["content"] = {
  text: "  A partial line.\nThe next line.  ",
  highlight: {
    page: 2,
    rectangles: [{ x: 0.1, y: 0.2, width: 0.3, height: 0.1 }],
  },
};
const source = {
  bibliography: {
    title: { value: "Public record" },
    authors: { value: ["A. Writer", "B. Author"] },
    date: { value: "2025" },
    url: { value: "https://example.test/report.pdf" },
  },
};

it("copies the exact captured text with known bibliography and printed and physical page", async () => {
  const citation = pdfCitationText(source, selection, "iv");
  expect(citation).toBe(
    selection.text +
      "\n\n— A. Writer, B. Author, Public record, 2025, p. iv (PDF page 2), https://example.test/report.pdf",
  );
  const write = vi.fn(async (_value: string) => {});
  expect(await copyPdfCitation(citation, write)).toEqual({ copied: true });
  expect(write).toHaveBeenCalledExactlyOnceWith(citation);
  expect(pdfCitationText({ bibliography: {} }, selection, "2")).toBe(
    selection.text + "\n\n— PDF, p. 2",
  );
  expect(pdfCitationText({ bibliography: {} }, selection)).toBe(
    selection.text + "\n\n— PDF, p. 2",
  );
});

it("returns the exact selectable fallback when clipboard access is absent or refused", async () => {
  const citation = pdfCitationText(source, selection);
  expect(await copyPdfCitation(citation)).toEqual({
    copied: false,
    text: citation,
  });
  expect(
    await copyPdfCitation(citation, async () => {
      throw new Error("Denied");
    }),
  ).toEqual({ copied: false, text: citation });
});

it("freezes a staged quote only for an admitted writer and retains read-only selection", () => {
  const different = { ...selection, text: "Different selection" };
  expect(
    pdfQuoteRailSelection({
      readable: true,
      canWrite: true,
      pending: selection,
      selected: different,
    }),
  ).toBe(selection);
  expect(
    pdfQuoteRailSelection({
      readable: true,
      canWrite: false,
      pending: selection,
      selected: different,
    }),
  ).toBe(different);
  expect(
    pdfQuoteRailSelection({
      readable: false,
      canWrite: true,
      pending: selection,
      selected: different,
    }),
  ).toBeUndefined();
  expect(
    pdfQuoteRailSelection({
      readable: true,
      canWrite: false,
      pending: selection,
      selected: undefined,
    }),
  ).toBeUndefined();
  const digest = "a".repeat(64);
  expect(restorePdfQuoteDraft(true, digest, { digest, selection })).toEqual(
    selection,
  );
  expect(
    restorePdfQuoteDraft(false, digest, { digest, selection }),
  ).toBeUndefined();
  expect(
    restorePdfQuoteDraft(true, "b".repeat(64), { digest, selection }),
  ).toBeUndefined();
  expect(
    restorePdfQuoteDraft(true, digest, {
      digest,
      selection: { ...selection, highlight: { page: 0, rectangles: [] } },
    }),
  ).toBeUndefined();
});

it("confirms only the current exact range, role and document/render scope", () => {
  const anchor = {} as Node;
  const focus = {} as Node;
  const intent: PdfCrossPageIntent = {
    action: "log",
    content: selection,
    scope: "scope",
    lastPage: 3,
    anchor,
    focus,
    anchorOffset: 4,
    focusOffset: 2,
  };
  const actual = {
    kind: "cross-page" as const,
    content: selection,
    lastPage: 3,
  };
  const native = {
    anchorNode: anchor,
    focusNode: focus,
    anchorOffset: 4,
    focusOffset: 2,
  };
  expect(
    pdfCrossPageIntentIsCurrent(intent, "scope", true, actual, native),
  ).toBe(true);
  expect(
    pdfCrossPageIntentIsCurrent(intent, "scope", false, actual, native),
  ).toBe(false);
  expect(
    pdfCrossPageIntentIsCurrent(
      { ...intent, action: "copy" },
      "scope",
      false,
      actual,
      native,
    ),
  ).toBe(true);
  expect(
    pdfCrossPageIntentIsCurrent(intent, "different", true, actual, native),
  ).toBe(false);
  expect(
    pdfCrossPageIntentIsCurrent(
      intent,
      "scope",
      true,
      { kind: "empty" },
      native,
    ),
  ).toBe(false);
  expect(
    pdfCrossPageIntentIsCurrent(intent, "scope", true, actual, {
      ...native,
      focusOffset: 3,
    }),
  ).toBe(false);
  expect(
    pdfCrossPageIntentIsCurrent(intent, "scope", true, actual, {
      ...native,
      anchorNode: {} as Node,
    }),
  ).toBe(false);
});

it("does not intercept ordinary editable, composing or non-copy keys", () => {
  const event = {
    key: "c",
    ctrlKey: true,
    metaKey: false,
    altKey: false,
    isComposing: false,
    repeat: false,
  };
  expect(isPdfCopyShortcut(event, false)).toBe(true);
  expect(
    isPdfCopyShortcut({ ...event, ctrlKey: false, metaKey: true }, false),
  ).toBe(true);
  expect(isPdfCopyShortcut(event, true)).toBe(false);
  expect(isPdfCopyShortcut({ ...event, isComposing: true }, false)).toBe(false);
  expect(isPdfCopyShortcut({ ...event, key: "v" }, false)).toBe(false);
});

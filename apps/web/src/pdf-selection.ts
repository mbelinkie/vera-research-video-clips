import {
  PdfQuoteContentSchema,
  type PdfQuoteRequest,
} from "@research-video/contracts";

type Box = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom">;

export function pdfQuoteFromSelection(
  page: number,
  box: Box,
  text: string,
  rects: readonly Box[],
) {
  const pageWidth = box.right - box.left;
  const pageHeight = box.bottom - box.top;
  if (
    !Number.isFinite(pageWidth) ||
    !Number.isFinite(pageHeight) ||
    pageWidth <= 0 ||
    pageHeight <= 0
  )
    return undefined;

  const rectangles = rects.flatMap((rect) => {
    const left = Math.max(rect.left, box.left);
    const top = Math.max(rect.top, box.top);
    const right = Math.min(rect.right, box.right);
    const bottom = Math.min(rect.bottom, box.bottom);
    if (right <= left || bottom <= top) return [];
    const x = (left - box.left) / pageWidth;
    const y = (top - box.top) / pageHeight;
    return [
      {
        x,
        y,
        width: Math.min(1 - x, (right - left) / pageWidth),
        height: Math.min(1 - y, (bottom - top) / pageHeight),
      },
    ];
  });
  const result = PdfQuoteContentSchema.safeParse({
    text,
    highlight: { page, rectangles },
  });
  return result.success ? result.data : undefined;
}

type PdfSelectionProblem = "too-long" | "too-many-rectangles";

export type PdfSelectionOutcome =
  | { kind: "empty" }
  | { kind: "outside" }
  | { kind: PdfSelectionProblem }
  | { kind: "valid"; content: PdfQuoteRequest["content"] };

type PdfSelectionState = {
  content: PdfQuoteRequest["content"] | undefined;
  outside: boolean;
  problem?: PdfSelectionProblem;
};

export const initialPdfSelection: PdfSelectionState = {
  content: undefined,
  outside: false,
};

export function updatePdfSelection(
  state: PdfSelectionState,
  outcome: PdfSelectionOutcome | { kind: "reset" },
): PdfSelectionState {
  switch (outcome.kind) {
    case "valid":
      return { content: outcome.content, outside: false };
    case "outside":
      return { content: undefined, outside: true };
    case "too-long":
    case "too-many-rectangles":
      return { content: undefined, outside: false, problem: outcome.kind };
    case "empty":
      // A collapsed selection or ordinary click is not a new rejection.
      // Keep an existing explanation until a valid selection or explicit reset.
      return state.content ? { ...state, content: undefined } : state;
    case "reset":
      return initialPdfSelection;
  }
}

export function readPdfSelection(
  page: number,
  wrapper: HTMLElement,
  layer: HTMLElement,
): PdfSelectionOutcome {
  const selection = layer.ownerDocument.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    selection.rangeCount !== 1 ||
    !selection.anchorNode ||
    !selection.focusNode
  )
    return { kind: "empty" };
  const anchorInside = layer.contains(selection.anchorNode);
  const focusInside = layer.contains(selection.focusNode);
  if (anchorInside !== focusInside) return { kind: "outside" };
  if (!anchorInside || !focusInside) return { kind: "empty" };
  const selectedText = selection.toString();
  if (selectedText.length > 100_000) return { kind: "too-long" };
  if (!selectedText.trim()) return { kind: "empty" };
  const selectionRange = selection.getRangeAt(0);
  const textNodes = layer.ownerDocument.createTreeWalker(
    layer,
    4 /* NodeFilter.SHOW_TEXT */,
  );
  const textRange = layer.ownerDocument.createRange();
  const rects = [];
  // Collect only text-fragment bounds. A range spanning multiple PDF.js spans
  // also returns complete element boxes, which can duplicate or enlarge them.
  for (let node = textNodes.nextNode(); node; node = textNodes.nextNode()) {
    if (!selectionRange.intersectsNode(node)) continue;
    textRange.setStart(
      node,
      node === selectionRange.startContainer ? selectionRange.startOffset : 0,
    );
    textRange.setEnd(
      node,
      node === selectionRange.endContainer
        ? selectionRange.endOffset
        : (node.textContent?.length ?? 0),
    );
    const fragmentRects = textRange.getClientRects();
    if (rects.length + fragmentRects.length > 200)
      return { kind: "too-many-rectangles" };
    rects.push(...fragmentRects);
  }
  const content = pdfQuoteFromSelection(
    page,
    wrapper.getBoundingClientRect(),
    selectedText,
    rects,
  );
  return content ? { kind: "valid", content } : { kind: "empty" };
}

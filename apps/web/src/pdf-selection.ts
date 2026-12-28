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
  | { kind: "valid"; content: PdfQuoteRequest["content"] }
  | {
      kind: "cross-page";
      content: PdfQuoteRequest["content"];
      lastPage: number;
    };

type PdfSelectionState = {
  content: PdfQuoteRequest["content"] | undefined;
  outside: boolean;
  problem?: PdfSelectionProblem;
  lastPage?: number;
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
    case "cross-page":
      return {
        content: outcome.content,
        outside: false,
        lastPage: outcome.lastPage,
      };
    case "outside":
      return { content: undefined, outside: true };
    case "too-long":
    case "too-many-rectangles":
      return { content: undefined, outside: false, problem: outcome.kind };
    case "empty":
      // A collapsed selection or ordinary click is not a new rejection.
      // Keep an existing explanation until a valid selection or explicit reset.
      return state.content
        ? {
            content: undefined,
            outside: state.outside,
            ...(state.problem ? { problem: state.problem } : {}),
          }
        : state;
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
  return readPdfRange(
    page,
    wrapper,
    layer,
    selection.getRangeAt(0),
    selectedText,
  );
}

function readPdfRange(
  page: number,
  wrapper: HTMLElement,
  layer: HTMLElement,
  selectionRange: Range,
  selectedText: string,
): PdfSelectionOutcome {
  if (selectedText.length > 100_000) return { kind: "too-long" };
  if (!selectedText.trim()) return { kind: "empty" };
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

/** Native Range is in document order even for a backward drag. Only the
 * actual earlier-page intersection is eligible for capture. */
export function readPdfReaderSelection(
  reader: HTMLElement,
): PdfSelectionOutcome {
  const selection = reader.ownerDocument.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    selection.rangeCount !== 1 ||
    !selection.anchorNode ||
    !selection.focusNode
  )
    return { kind: "empty" };
  const pages = Array.from(
    reader.querySelectorAll<HTMLElement>(
      ".pdf-page[data-pdf-page][data-pdf-ready=true]",
    ),
  ).flatMap((wrapper) => {
    const layer = wrapper.querySelector<HTMLElement>(".pdf-text-layer");
    return layer
      ? [{ page: Number(wrapper.dataset.pdfPage), wrapper, layer }]
      : [];
  });
  const anchor = pages.find((p) => p.layer.contains(selection.anchorNode));
  const focus = pages.find((p) => p.layer.contains(selection.focusNode));
  if (!anchor && !focus) return { kind: "empty" };
  if (!anchor || !focus) return { kind: "outside" };
  if (anchor === focus)
    return readPdfSelection(anchor.page, anchor.wrapper, anchor.layer);
  const first = anchor.page < focus.page ? anchor : focus;
  const last = anchor.page < focus.page ? focus : anchor;
  if (last.page - first.page !== 1) return { kind: "outside" };
  if (selection.toString().length > 100_000) return { kind: "too-long" };
  const range = selection.getRangeAt(0).cloneRange();
  if (
    !first.layer.contains(range.startContainer) ||
    !last.layer.contains(range.endContainer)
  )
    return { kind: "outside" };
  range.setEnd(first.layer, first.layer.childNodes.length);
  const kept = pdfEarlierPageText(range.toString(), selection.toString());
  if (kept === undefined) return { kind: "outside" };
  const result = readPdfRange(
    first.page,
    first.wrapper,
    first.layer,
    range,
    kept,
  );
  return result.kind === "valid"
    ? { kind: "cross-page", content: result.content, lastPage: last.page }
    : result;
}

/** Range.toString includes the actual text nodes, but native Selection.toString
 * also includes layout line breaks between those nodes. Match the earlier
 * page's range against the native prefix, preserving native whitespace, rather
 * than manufacturing a join or trimming words at the page boundary. */
export function pdfEarlierPageText(
  raw: string,
  native: string,
): string | undefined {
  let index = 0;
  let end = 0;
  for (const char of raw) {
    if (native.startsWith(char, index)) {
      index += char.length;
      end = index;
      continue;
    }
    if (/\s/u.test(char)) {
      // PDF.js may collapse layout whitespace in its selectable text.
      if (index < native.length && /\s/u.test(native[index]!)) {
        while (index < native.length && /\s/u.test(native[index]!)) index++;
        end = index;
      }
      continue;
    }
    while (index < native.length && /\s/u.test(native[index]!)) index++;
    if (!native.startsWith(char, index)) return undefined;
    index += char.length;
    end = index;
  }
  return native.slice(0, end);
}

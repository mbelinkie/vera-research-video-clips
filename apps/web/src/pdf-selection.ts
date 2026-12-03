import { PdfQuoteRequestSchema } from "@research-video/contracts";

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
  const result = PdfQuoteRequestSchema.shape.content.safeParse({
    text,
    highlight: { page, rectangles },
  });
  return result.success ? result.data : undefined;
}

// PDF.js text is kept un-normalized so the layer matches the page, which leaves
// ligature glyphs such as U+FB01. Normalize before saving, as the PDF.js viewer
// does on copy, so Library search finds "final finding".
export function normalizePdfText(text: string) {
  return text.normalize("NFKC").replaceAll("\0", "");
}

export function readPdfSelection(
  page: number,
  wrapper: HTMLElement,
  layer: HTMLElement,
) {
  const selection = layer.ownerDocument.getSelection();
  if (
    !selection ||
    selection.isCollapsed ||
    selection.rangeCount !== 1 ||
    !layer.contains(selection.anchorNode) ||
    !layer.contains(selection.focusNode)
  )
    return undefined;
  const selectedText = normalizePdfText(selection.toString());
  if (selectedText.length > 100_000 || !selectedText.trim()) return undefined;
  const selectionRange = selection.getRangeAt(0);
  const textNodes = layer.ownerDocument.createTreeWalker(
    layer,
    NodeFilter.SHOW_TEXT,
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
    rects.push(...textRange.getClientRects());
    if (rects.length > 200) return undefined;
  }
  return pdfQuoteFromSelection(
    page,
    wrapper.getBoundingClientRect(),
    selectedText,
    rects,
  );
}

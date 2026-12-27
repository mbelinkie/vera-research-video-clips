import {
  matchItemRanges,
  samePdfTextItems,
  type IndexedPdfPage,
  type PdfMatch,
} from "./pdf-search-index.ts";

export type PageRect = {
  left: number;
  top: number;
  width: number;
  height: number;
};
type Box = Pick<DOMRectReadOnly, "left" | "top" | "right" | "bottom">;

export function localPdfRect(page: Box, rect: Box): PageRect | undefined {
  const left = Math.max(page.left, rect.left);
  const top = Math.max(page.top, rect.top);
  const right = Math.min(page.right, rect.right);
  const bottom = Math.min(page.bottom, rect.bottom);
  if (
    ![left, top, right, bottom].every(Number.isFinite) ||
    right <= left ||
    bottom <= top
  )
    return undefined;
  return {
    left: left - page.left,
    top: top - page.top,
    width: right - left,
    height: bottom - top,
  };
}

export function matchesForPdfPage(
  matches: readonly PdfMatch[],
  page: number,
): PdfMatch[] {
  let lo = 0;
  let hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (matches[mid]!.page < page) lo = mid + 1;
    else hi = mid;
  }
  const out: PdfMatch[] = [];
  for (let i = lo; i < matches.length && matches[i]!.page === page; i++)
    out.push(matches[i]!);
  return out;
}

/** Validate the entire extraction before anchoring any marks. Use PDF.js's
 * actual text divs (not child order or normalized search text). Never set a
 * DOM Selection here: the original transparent layer owns quote capture. */
export function pdfMatchGeometry(
  page: IndexedPdfPage,
  strings: readonly string[],
  divs: readonly HTMLElement[],
  layer: HTMLElement,
  wrapper: HTMLElement,
) {
  if (divs.length !== strings.length || !samePdfTextItems(page, strings))
    return undefined;
  const bounds = wrapper.getBoundingClientRect();
  return (match: PdfMatch): PageRect[] | undefined => {
    const items = matchItemRanges(page, match);
    if (!items.length) return undefined;
    const rects: PageRect[] = [];
    for (const item of items) {
      const div = divs[item.item];
      const node = div?.firstChild;
      if (
        !div ||
        !layer.contains(div) ||
        !node ||
        node.nodeType !== 3 ||
        node.textContent !== strings[item.item] ||
        div.childNodes.length !== 1
      )
        return undefined;
      const range = layer.ownerDocument.createRange();
      range.setStart(node, item.start);
      range.setEnd(node, item.end);
      const before = rects.length;
      for (const rect of range.getClientRects()) {
        const local = localPdfRect(bounds, rect);
        if (local) rects.push(local);
      }
      if (
        rects.length === before &&
        strings[item.item]?.slice(item.start, item.end).trim()
      )
        return undefined;
    }
    return rects.length ? rects : undefined;
  };
}

/** Clip an independent, identically transformed ink layer to the exact
 * range rectangles. Same-winding subpaths make overlapping hits a union. */
export function pdfInkClip(rects: readonly PageRect[]) {
  return rects
    .map(
      ({ left: x, top: y, width, height }) =>
        `M ${x} ${y} h ${width} v ${height} h ${-width} Z`,
    )
    .join(" ");
}

export type PdfInkBlend = "multiply" | "darken" | "lighten";

/** A keyword is thickened in short slices along its line, because what is
 * behind it can change partway: a highlight that stops, or a dark cell. */
export function pdfInkSlices({ width, height }: PageRect) {
  const vertical = height > width;
  const [along, across] = vertical ? [height, width] : [width, height];
  // About four slices to a line's height. A box this short could be a line
  // running either way, so it stays whole.
  const count =
    along < 2 * across
      ? 1
      : Math.min(256, Math.max(1, Math.round((along / across) * 4)));
  return { vertical, count };
}

/** How to thicken the letters in each slice without changing what is behind
 * them. `pixels` samples the keyword with its line running left to right. The
 * background is the middle value of the slice and its near neighbours, since
 * letters cover less than half of a line. The slice itself counts twice, so
 * the background next door does not win at the edge between two. */
export function pdfInkBlends(
  pixels: ArrayLike<number>,
  columns: number,
  slices: number,
): PdfInkBlend[] {
  const wide = columns / slices;
  const light: number[][] = Array.from({ length: slices }, () => []);
  for (let i = 0; i * 4 + 3 < pixels.length; i++)
    light[Math.floor((i % columns) / wide)]!.push(
      0.299 * pixels[i * 4]! +
        0.587 * pixels[i * 4 + 1]! +
        0.114 * pixels[i * 4 + 2]!,
    );
  return light.map((own, i) => {
    const near = light
      .slice(Math.max(0, i - 2), i + 3)
      .concat([own])
      .flat()
      .sort((a, b) => a - b);
    const background = near[near.length >> 1] ?? 255;
    const ink = own.reduce((sum, each) => sum + each - background, 0);
    if (ink > 0) return "lighten";
    return background >= 250 ? "multiply" : "darken"; // 250 and up is paper
  });
}

/** Join neighbouring slices that are thickened the same way. */
export function pdfInkRuns(
  { left, top, width, height }: PageRect,
  vertical: boolean,
  blends: readonly PdfInkBlend[],
) {
  const runs: { blend: PdfInkBlend; rect: PageRect }[] = [];
  for (let from = 0, to = 0; from < blends.length; from = to) {
    const blend = blends[from]!;
    while (to < blends.length && blends[to] === blend) to++;
    const [start, size] = [from / blends.length, (to - from) / blends.length];
    runs.push({
      blend,
      rect: vertical
        ? { left, top: top + height * start, width, height: height * size }
        : { left: left + width * start, top, width: width * size, height },
    });
  }
  return runs;
}

export function pdfMatchScroll(
  rect: PageRect,
  pageOffset: { left: number; top: number },
  pane: { left: number; top: number; width: number; height: number },
) {
  return {
    left: Math.max(
      0,
      pane.left + pageOffset.left + rect.left - (pane.width - rect.width) / 2,
    ),
    top: Math.max(
      0,
      pane.top + pageOffset.top + rect.top - (pane.height - rect.height) / 2,
    ),
  };
}

/** Deduplicate overlapping keywords before performing DOM geometry reads. */
export function mergePdfMatches(matches: readonly PdfMatch[]): PdfMatch[] {
  const sorted = [...matches].sort(
    (a, b) => a.page - b.page || a.start - b.start || a.end - b.end,
  );
  const merged: PdfMatch[] = [];
  for (const match of sorted) {
    const last = merged.at(-1);
    if (last && last.page === match.page && last.end >= match.start)
      last.end = Math.max(last.end, match.end);
    else merged.push({ ...match });
  }
  return merged;
}

const whollyIn = (rect: DOMRectReadOnly, pane: Box) =>
  rect.height > 0 &&
  rect.top >= pane.top &&
  rect.bottom <= pane.bottom &&
  rect.left >= pane.left &&
  rect.right <= pane.right;

/** Whether the character at a place in the text is inside the pane. */
export function pdfTextInView(
  { node, offset }: { node: Node; offset: number },
  pane: Box,
) {
  const range = node.ownerDocument!.createRange();
  range.setStart(node, offset);
  range.setEnd(node, offset + 1);
  return whollyIn(range.getBoundingClientRect(), pane);
}

/** Where a keyboard selection starts when the page holds none: the first word
 * in view, as on the saved web page. PDF text order is not always reading
 * order, so this goes by position: the highest line, and the leftmost column
 * when several start level with it. With no whole word in view, such as over
 * a figure, it is the text nearest to the pane. */
export function firstPdfTextInView(
  layer: HTMLElement,
  pane: Box,
): { node: Node; offset: number } | undefined {
  const walker = layer.ownerDocument.createTreeWalker(layer, 4);
  const range = layer.ownerDocument.createRange();
  const box = (node: Node, start: number, end: number) => {
    range.setStart(node, start);
    range.setEnd(node, end);
    return range.getBoundingClientRect();
  };
  type Found = { node: Node; offset: number; rect: DOMRect };
  const inView: Found[] = [];
  let nearest: { node: Node; offset: number } | undefined;
  let least = Infinity;
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const text = node.textContent ?? "";
    const first = text.search(/\S/);
    if (first < 0) continue;
    const line = box(node, 0, text.length);
    const away =
      Math.max(pane.top - line.bottom, line.top - pane.bottom, 0) +
      Math.max(pane.left - line.right, line.left - pane.right, 0);
    if (away < least) {
      least = away;
      nearest = { node, offset: first };
    }
    if (away > 0) continue;
    for (const word of text.matchAll(/\S+/g)) {
      const rect = box(node, word.index, word.index + 1);
      if (whollyIn(rect, pane)) {
        inView.push({ node, offset: word.index, rect });
        break;
      }
    }
  }
  let best: Found | undefined;
  for (const each of inView)
    if (!best || each.rect.top < best.rect.top) best = each;
  if (!best) return nearest;
  const level = (best.rect.top + best.rect.bottom) / 2;
  for (const each of inView)
    if (each.rect.top < level && each.rect.left < best.rect.left) best = each;
  return { node: best.node, offset: best.offset };
}

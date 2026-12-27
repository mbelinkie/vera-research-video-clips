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

type Raster = { data: Uint8ClampedArray; width: number; height: number };

/** Which slices of a line, each a quarter of its height, have a background
 * that changes along the line, such as where a highlight stops. */
function changingSlices({ data, width, height }: Raster) {
  const vertical = height > width;
  const [along, across] = vertical ? [height, width] : [width, height];
  const size = Math.max(1, Math.round(across / 4));
  const changing = new Set<number>();
  for (let i = 0; i < along; i++) {
    const slice = Math.floor(i / size);
    const start = slice * size;
    for (let j = 0; j < across && !changing.has(slice); j++) {
      const [at, first] = (
        vertical
          ? [i * width + j, start * width + j]
          : [j * width + i, j * width + start]
      ).map((pixel) => pixel * 4) as [number, number];
      for (let channel = 0; channel < 3; channel++)
        if (Math.abs(data[at + channel]! - data[first + channel]!) >= 8)
          changing.add(slice);
    }
  }
  return (x: number, y: number) =>
    changing.has(Math.floor((vertical ? y : x) / size));
}

/** The extra ink that makes the letters in one part of a page bold: the
 * page's own letters again, `shift` pixels to the right. `paper` is the same
 * part drawn without its text, so every pixel's letters are known exactly and
 * nothing behind them can change. Where the background itself changes, the
 * letters stay just as the PDF drew them. `darken` is for a multiply layer and
 * `lighten` for a screen layer; pixels without extra ink stay transparent.
 *
 * In a scan the letters belong to the picture and the two rasters are equal.
 * Then the picture itself is shifted, only ever darker, or only ever lighter
 * where it is nearly black. */
export function pdfBoldInk(page: Raster, paper: Raster, shift: number) {
  const { width, height } = page;
  const darken = new Uint8ClampedArray(page.data.length);
  const lighten = new Uint8ClampedArray(page.data.length);
  const least = 3; // Below this a difference is rounding, not ink.
  let letters = false;
  for (let i = 0; i < page.data.length && !letters; i++)
    letters = Math.abs(page.data[i]! - paper.data[i]!) >= least;
  let nearlyBlack = false;
  if (!letters) {
    const green = page.data.filter((_, i) => i % 4 === 1).sort();
    nearlyBlack = green[green.length >> 1]! < 64;
  }
  const leaveAlone = letters ? changingSlices(paper) : () => false;
  const whole = Math.floor(shift);
  const part = shift - whole;
  let [anyDark, anyLight] = [false, false];
  for (let y = 0; y < height; y++)
    for (let x = whole + 1; x < width; x++) {
      if (leaveAlone(x, y)) continue;
      const at = (y * width + x) * 4;
      const near = at - whole * 4;
      const moved = ({ data }: Raster, channel: number) =>
        data[near + channel]! * (1 - part) + data[near - 4 + channel]! * part;
      const dark = [255, 255, 255];
      const light = [0, 0, 0];
      let [darker, lighter] = [false, false];
      for (let channel = 0; channel < 3; channel++) {
        const ink = moved(page, channel);
        const behind = letters
          ? moved(paper, channel)
          : page.data[at + channel]!;
        if (behind - ink >= least && !nearlyBlack) {
          dark[channel] = (255 * ink) / behind;
          darker = true;
        } else if (ink - behind >= least && (letters || nearlyBlack)) {
          light[channel] = (255 * (ink - behind)) / (255 - behind);
          lighter = true;
        }
      }
      if (darker) darken.set([...dark, 255], at);
      if (lighter) lighten.set([...light, 255], at);
      anyDark ||= darker;
      anyLight ||= lighter;
    }
  return {
    darken: anyDark ? darken : undefined,
    lighten: anyLight ? lighten : undefined,
  };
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

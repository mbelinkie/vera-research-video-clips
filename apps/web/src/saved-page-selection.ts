/**
 * Selecting words on a saved web page (#865), from the words' own boxes.
 * Everything here is in the page's points and knows nothing about the screen.
 */
import {
  savedPageExcerpt,
  type SavedPageText,
  type SavedPageWordRange,
} from "@research-video/contracts";

type Box = { x: number; y: number; width: number; height: number };
type Rectangle = Box;
/** The word where a selection began, and the word it now reaches. */
export type WordSelection = { anchor: number; focus: number };

/** Words side by side on one line of one paragraph, `start` to `end`. */
type Line = { start: number; end: number; block: number } & Edges;
type Edges = { left: number; top: number; right: number; bottom: number };
/** The part of a paragraph that is in one column. */
type Block = Edges & { first: number; last: number };

export type SavedPageIndex = {
  words: SavedPageText["words"];
  paragraphs: SavedPageText["paragraphs"];
  lines: readonly Line[];
  blocks: readonly Block[];
  /** Each word's line. */
  lineOf: Uint32Array;
  /** Each word's place from left to right on its line. */
  place: Uint32Array;
};

const edges = ({ x, y, width, height }: Box): Edges => ({
  left: x,
  top: y,
  right: x + width,
  bottom: y + height,
});
function widen(to: Edges, by: Edges) {
  to.left = Math.min(to.left, by.left);
  to.top = Math.min(to.top, by.top);
  to.right = Math.max(to.right, by.right);
  to.bottom = Math.max(to.bottom, by.bottom);
}
/** They share at least half of the shorter one's height. */
const sideBySide = (a: Edges, b: Edges) =>
  Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) >
  Math.min(a.bottom - a.top, b.bottom - b.top) / 2;

export function indexSavedPage({
  words,
  paragraphs,
}: Pick<SavedPageText, "words" | "paragraphs">): SavedPageIndex {
  const lines: Line[] = [];
  const blocks: Block[] = [];
  const lineOf = new Uint32Array(words.length);
  for (const [i, word] of words.entries()) {
    const box = edges(word);
    const line = lines.at(-1);
    const before = words[i - 1];
    const sameParagraph = before?.paragraph === word.paragraph;
    // A wide gap between columns that happen to line up is not one line. Mixed
    // directions leave such gaps too, until the words between them arrive.
    const apart =
      !!line &&
      !word.rtl &&
      !paragraphs[word.paragraph]?.rtl &&
      box.left - line.right > 3 * word.height;
    if (line && sameParagraph && !apart && sideBySide(line, box)) {
      widen(line, box);
      line.end = i;
    } else {
      const block = blocks.at(-1);
      // Reading goes down a column. Going back up starts the next one.
      if (block && line && sameParagraph && !apart && box.top >= line.top)
        block.last = lines.length;
      else blocks.push({ ...box, first: lines.length, last: lines.length });
      lines.push({ start: i, end: i, block: blocks.length - 1, ...box });
    }
    lineOf[i] = lines.length - 1;
    widen(blocks.at(-1)!, box);
  }
  const place = new Uint32Array(words.length);
  for (const { start, end } of lines)
    Array.from({ length: end - start + 1 }, (_, k) => start + k)
      .sort((a, b) => words[a]!.x - words[b]!.x || a - b)
      .forEach((word, at) => (place[word] = at));
  return { words, paragraphs, lines, blocks, lineOf, place };
}

const outside = (value: number, low: number, high: number) =>
  Math.max(low - value, 0, value - high);

/** The word of a line nearest to `x`. */
function nearestOnLine({ words }: SavedPageIndex, line: Line, x: number) {
  let best = line.start;
  let least = Infinity;
  for (let i = line.start; i <= line.end; i++) {
    const word = words[i]!;
    const away = outside(x, word.x, word.x + word.width);
    if (away < least) [best, least] = [i, away];
  }
  return best;
}

/**
 * The word at a point, or the nearest: first the paragraph (in its column),
 * then its line, then along the line. A page without words has none.
 */
export function wordAt(page: SavedPageIndex, x: number, y: number) {
  let block: Block | undefined;
  let least = Infinity;
  for (const each of page.blocks) {
    const across = outside(x, each.left, each.right);
    const down = 2 * outside(y, each.top, each.bottom);
    // The smaller of two that both hold the point is the more exact.
    const size = (each.right - each.left) * (each.bottom - each.top);
    const score = (across * across + down * down) * 1e6 + size / 1e6;
    if (score < least) [block, least] = [each, score];
  }
  if (!block) return undefined;
  let line = page.lines[block.first]!;
  least = Infinity;
  for (let i = block.first; i <= block.last; i++) {
    const each = page.lines[i]!;
    const away =
      outside(y, each.top, each.bottom) * 1e3 +
      Math.abs(y - (each.top + each.bottom) / 2);
    if (away < least) [line, least] = [each, away];
  }
  return nearestOnLine(page, line, x);
}

/** The next line up or down in reading order, past any beside this one. */
function lineBeyond(page: SavedPageIndex, from: number, step: 1 | -1) {
  const here = page.lines[from]!;
  for (let i = from + step; page.lines[i]; i += step)
    if (!sideBySide(here, page.lines[i]!)) return page.lines[i]!;
  return undefined;
}

export type MoveKey =
  "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End";
const moveKeys = new Set<string>([
  "ArrowLeft",
  "ArrowRight",
  "ArrowUp",
  "ArrowDown",
  "Home",
  "End",
]);
export const isMoveKey = (key: string): key is MoveKey => moveKeys.has(key);

export const wordMiddle = ({ x, width }: Box) => x + width / 2;

/**
 * Where a key takes the word `from`. Left and Right follow the direction the
 * paragraph of `reading` is read in. While a selection grows that is where it
 * began, so one key never goes back and forth between two directions. Up and
 * Down keep to `goal`, the place across the page they started from.
 */
export function moveWord(
  page: SavedPageIndex,
  from: number,
  key: MoveKey,
  goal: number,
  reading = from,
) {
  const last = page.words.length - 1;
  const line = page.lines[page.lineOf[from]!]!;
  if (key === "Home") return line.start;
  if (key === "End") return line.end;
  if (key === "ArrowUp" || key === "ArrowDown") {
    const step = key === "ArrowDown" ? 1 : -1;
    const next = lineBeyond(page, page.lineOf[from]!, step);
    if (next) return nearestOnLine(page, next, goal);
    return step === 1 ? last : 0;
  }
  const rtl = page.paragraphs[page.words[reading]!.paragraph]!.rtl;
  const step = (key === "ArrowRight") === rtl ? -1 : 1;
  return Math.min(last, Math.max(0, from + step));
}

export const wordRange = ({
  anchor,
  focus,
}: WordSelection): SavedPageWordRange => ({
  start: Math.min(anchor, focus),
  end: Math.max(anchor, focus),
});

/** Every word of the paragraph that holds this one. */
export function paragraphOf({ words }: SavedPageIndex, at: number) {
  const { paragraph } = words[at]!;
  let [anchor, focus] = [at, at];
  while (words[anchor - 1]?.paragraph === paragraph) anchor--;
  while (words[focus + 1]?.paragraph === paragraph) focus++;
  return { anchor, focus };
}

export const selectedText = (
  { words }: SavedPageIndex,
  range: SavedPageWordRange,
) => savedPageExcerpt(words, range);

/**
 * Where to draw a run of words. Words next to each other share a box. A line
 * that mixes directions can put an unselected word between two selected ones;
 * then each side has its own box, so only the selected words are covered.
 */
export function selectedBoxes(
  page: SavedPageIndex,
  { start, end }: SavedPageWordRange,
): Rectangle[] {
  const boxes: Rectangle[] = [];
  for (let l = page.lineOf[start]!; l <= page.lineOf[end]!; l++) {
    const line = page.lines[l]!;
    const from = Math.max(start, line.start);
    const to = Math.min(end, line.end);
    const add = ({ left, right }: Edges) =>
      boxes.push({
        x: left,
        y: line.top,
        width: right - left,
        height: line.bottom - line.top,
      });
    if (from === line.start && to === line.end) {
      add(line);
      continue;
    }
    const chosen = Array.from({ length: to - from + 1 }, (_, k) => from + k);
    chosen.sort((a, b) => page.place[a]! - page.place[b]!);
    let run: Edges | undefined;
    chosen.forEach((word, k) => {
      const box = edges(page.words[word]!);
      if (run && page.place[word]! === page.place[chosen[k - 1]!]! + 1)
        widen(run, box);
      else {
        if (run) add(run);
        run = box;
      }
    });
    if (run) add(run);
  }
  return boxes;
}

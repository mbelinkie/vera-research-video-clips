import { describe, expect, it } from "vitest";
import type { SavedPageWord } from "@research-video/contracts";
import {
  indexSavedPage,
  moveWord,
  paragraphOf,
  selectedBoxes,
  selectedText,
  wordAt,
  wordMiddle,
  wordRange,
  type MoveKey,
} from "./saved-page-selection.ts";

type Place = [text: string, x: number, y: number, rtl?: boolean];
/** Paragraphs of 40 x 12 point words. */
const page = (...paragraphs: { rtl?: boolean; words: Place[] }[]) => {
  const words: SavedPageWord[] = [];
  for (const [paragraph, { words: places }] of paragraphs.entries())
    for (const [k, [text, x, y, rtl = false]] of places.entries())
      words.push({
        text,
        x,
        y,
        width: 40,
        height: 12,
        before: !words.length ? "" : k ? " " : "\n",
        paragraph,
        rtl,
      });
  return indexSavedPage({
    words,
    paragraphs: paragraphs.map(({ rtl = false }) => ({ rtl })),
  });
};
type Index = ReturnType<typeof page>;
const text = (index: Index, start: number, end: number) =>
  selectedText(index, { start, end });
const at = (index: Index, x: number, y: number) => {
  const word = wordAt(index, x, y);
  return word === undefined ? undefined : index.words[word]!.text;
};
/** Presses keys from a word, as Shift with each key does. */
const press = (index: Index, from: number, ...keys: MoveKey[]) => {
  let focus = from;
  const goal = wordMiddle(index.words[from]!);
  for (const key of keys) focus = moveWord(index, focus, key, goal, from);
  const { start, end } = wordRange({ anchor: from, focus });
  return text(index, start, end);
};

// Two columns of one paragraph, side by side, then a paragraph across both.
const columns = page(
  {
    words: [
      ["a1", 0, 0],
      ["a2", 50, 0],
      ["a3", 0, 20],
      ["a4", 50, 20],
      ["a5", 0, 40],
      ["b1", 200, 0],
      ["b2", 250, 0],
      ["b3", 200, 20],
      ["b4", 250, 20],
    ],
  },
  { words: [["c1", 0, 80], ["c2", 50, 80]] }, // prettier-ignore
);

describe("finding a word", () => {
  it("takes the word under the pointer, and the nearest elsewhere", () => {
    expect(at(columns, 10, 5)).toBe("a1");
    expect(at(columns, 220, 25)).toBe("b3");
    // Between two lines, past a line's end, and in the margins.
    expect(at(columns, 60, 17)).toBe("a4");
    expect(at(columns, 95, 45)).toBe("a5");
    expect(at(columns, 900, 25)).toBe("b4");
    expect(at(columns, -50, 85)).toBe("c1");
    expect(at(columns, 60, 9_999)).toBe("c2");
  });
  it("has none on a page without words", () => {
    expect(at(page(), 5, 5)).toBeUndefined();
  });
  it("takes the word itself where a smaller paragraph's area covers it", () => {
    // A side box beside a paragraph that starts next to it and runs under it.
    const side = page(
      { words: [["s1", 200, 0], ["s2", 200, 20], ["s3", 200, 40], ["s4", 200, 60], ["s5", 200, 80]] }, // prettier-ignore
      { words: [["m1", 0, 60], ["m2", 0, 80], ["m3", 0, 100], ["m4", 260, 100]] }, // prettier-ignore
    );
    expect(at(side, 210, 65)).toBe("s4");
    expect(at(side, 210, 76)).toBe("s4");
    expect(at(side, 20, 65)).toBe("m1");
  });
  it("prefers a small paragraph inside another's area", () => {
    const inset = page(
      { words: [["w1", 0, 0], ["w2", 300, 0], ["w3", 0, 60], ["w4", 300, 60]] }, // prettier-ignore
      { words: [["in", 150, 30]] },
    );
    expect(at(inset, 160, 35)).toBe("in");
  });
});

describe("a line's words", () => {
  const raw = (...boxes: [string, number, number, number, number][]) =>
    indexSavedPage({
      paragraphs: [{ rtl: false }],
      words: boxes.map(([word, x, y, width, height], i) => ({
        text: word,
        x,
        y,
        width,
        height,
        before: i ? " " : "",
        paragraph: 0,
        rtl: false,
      })),
    });
  const lines = (index: Index) =>
    index.lines.map(({ start, end }) => text(index, start, end));
  it("aren't taken over by a large first letter", () => {
    const initial = raw(
      ["T", 0, 0, 40, 60],
      ["he", 44, 2, 20, 20],
      ["harbor", 70, 2, 60, 20],
      ["deep", 44, 29, 40, 20],
      ["along", 90, 29, 40, 20],
      ["wall", 0, 62, 40, 20],
    );
    expect(lines(initial)).toEqual(["T he harbor", "deep along", "wall"]);
    expect(at(initial, 60, 35)).toBe("deep");
    expect(at(initial, 20, 40)).toBe("T");
    expect(selectedBoxes(initial, { start: 0, end: 2 })).toEqual([
      { x: 0, y: 0, width: 40, height: 60 },
      { x: 44, y: 2, width: 86, height: 20 },
    ]);
  });
  it("include raised and lowered ones", () => {
    const formula = raw(
      ["H", 0, 0, 10, 20],
      ["2", 10, 12, 5, 10],
      ["O", 15, 0, 10, 20],
      ["1", 25, 0, 5, 9],
      ["is", 34, 0, 10, 20],
      ["wet", 0, 26, 20, 20],
    );
    expect(lines(formula)).toEqual(["H 2 O 1 is", "wet"]);
  });
  it("stay together across a wide gap, as in a list lined up with spaces", () => {
    const list = raw(
      ["oil", 0, 0, 30, 12],
      ["3", 300, 0, 10, 12],
      ["rope", 0, 20, 30, 12],
      ["9", 300, 20, 10, 12],
    );
    expect(lines(list)).toEqual(["oil 3", "rope 9"]);
    expect(at(list, 305, 5)).toBe("3");
    expect(at(list, 5, 25)).toBe("rope");
  });
});

describe("moving by key", () => {
  it("goes down one column, then to the top of the next", () => {
    expect(press(columns, 0, "ArrowDown")).toBe("a1 a2 a3");
    expect(press(columns, 0, "ArrowDown", "ArrowDown")).toBe("a1 a2 a3 a4 a5");
    // The next column's top line is beside this one's top, not its last line.
    expect(press(columns, 0, "ArrowDown", "ArrowDown", "ArrowDown")).toBe(
      "a1 a2 a3 a4 a5 b1",
    );
    expect(press(columns, 5, "ArrowUp")).toBe("a5 b1");
  });
  it("comes back the way it went", () => {
    const keys: MoveKey[] = ["ArrowDown", "ArrowDown", "ArrowRight"];
    const back: MoveKey[] = ["ArrowLeft", "ArrowUp", "ArrowUp"];
    expect(press(columns, 1, ...keys, ...back)).toBe("a2");
  });
  it("stops at the ends of the page and of a line", () => {
    expect(press(columns, 0, "ArrowLeft")).toBe("a1");
    expect(press(columns, 9, "ArrowDown", "ArrowRight")).toBe("c1 c2");
    expect(press(columns, 2, "End")).toBe("a3 a4");
    expect(press(columns, 3, "Home")).toBe("a3 a4");
  });
  it("moves down a table's column, not along its row", () => {
    const table = page(
      { words: [["r1c1", 0, 0]] },
      { words: [["r1c2", 100, 0]] },
      { words: [["r2c1", 0, 20]] },
      { words: [["r2c2", 100, 20]] },
    );
    expect(moveWord(table, 0, "ArrowDown", 20)).toBe(2);
    expect(moveWord(table, 3, "ArrowUp", 120)).toBe(1);
  });
  it("reads Left as forward from right to left, whatever it passes", () => {
    const mixed = page(
      {
        rtl: true,
        words: [
          ["א", 200, 0, true],
          ["VERA", 100, 0],
          ["Star", 150, 0],
          ["ב", 50, 0, true],
        ],
      },
      { words: [["next", 0, 20], ["last", 50, 20]] }, // prettier-ignore
    );
    const left: MoveKey[] = ["ArrowLeft", "ArrowLeft", "ArrowLeft"];
    expect(press(mixed, 0, ...left)).toBe("א VERA Star ב");
    // On into a paragraph that reads the other way, without turning back.
    expect(press(mixed, 0, ...left, "ArrowLeft", "ArrowLeft")).toBe(
      "א VERA Star ב\nnext last",
    );
    expect(press(mixed, 0, ...left, "ArrowRight")).toBe("א VERA Star");
  });
});

describe("drawing the selection", () => {
  const boxes = (index: Index, start: number, end: number) =>
    selectedBoxes(index, { start, end }).map(({ x, y, width }) => [
      x,
      y,
      width,
    ]);
  it("draws one box a line and never joins two columns", () => {
    expect(boxes(columns, 1, 6)).toEqual([
      [50, 0, 40],
      [0, 20, 90],
      [0, 40, 40],
      [200, 0, 90],
    ]);
  });
  it("leaves out an unselected word between two selected ones", () => {
    // Read א, VERA, Star. On screen: VERA, Star, א.
    const mixed = page({
      rtl: true,
      words: [
        ["א", 200, 0, true],
        ["VERA", 100, 0],
        ["Star", 150, 0],
      ],
    });
    expect(boxes(mixed, 0, 1)).toEqual([
      [100, 0, 40],
      [200, 0, 40],
    ]);
    expect(boxes(mixed, 0, 2)).toEqual([[100, 0, 140]]);
  });
});

it("selects a whole paragraph and keeps the exact text between words", () => {
  expect(paragraphOf(columns, 4)).toEqual({ anchor: 0, focus: 8 });
  const exact = indexSavedPage({
    paragraphs: [{ rtl: false }],
    words: ["日本", "語", "x"].map((word, i) => ({
      text: word,
      before: i === 2 ? "\u00a0\n\t" : "",
      x: i * 50,
      y: 0,
      width: 40,
      height: 12,
      paragraph: 0,
      rtl: false,
    })),
  });
  expect(text(exact, 0, 2)).toBe("日本語\u00a0\n\tx");
  expect(text(exact, 2, 2)).toBe("x");
});

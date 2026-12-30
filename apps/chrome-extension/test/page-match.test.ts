import { describe, expect, it } from "vitest";
import {
  agreesAround,
  chooseJoin,
  compareRows,
  compareWords,
  fingerprint,
  hasInk,
  judgeOverlap,
  samePicture,
  type Pixels,
  type ReadWord,
} from "../src/page-match.mjs";

const width = 400;

/** Lines of words drawn as stripes, like letters, on a white page. */
function sheet(height: number, seed = 0) {
  const data = new Uint8ClampedArray(4 * width * height).fill(255);
  const words: ReadWord[] = [];
  for (let line = 0; line * 24 + 20 < height; line++) {
    let x = 10;
    for (let index = 0; x < width - 70; index++) {
      const size = 20 + ((line * 13 + index * 29 + seed * 17) % 40);
      words.push({
        x,
        y: line * 24 + 2,
        width: size,
        height: 18,
        before: index ? " " : "",
        block: 1,
        color: [0, 0, 0, 1],
      });
      for (let y = line * 24 + 6; y < line * 24 + 17; y++)
        for (let ink = x; ink < x + size; ink += 4)
          for (const at of [ink, ink + 1])
            data.fill(0, 4 * (y * width + at), 4 * (y * width + at) + 3);
      x += size + 6;
    }
  }
  return { words, image: { data, width, height } satisfies Pixels };
}

const part = (image: Pixels, top: number, height: number): Pixels => ({
  width,
  height,
  data: image.data.slice(4 * width * top, 4 * width * (top + height)),
});

describe("a picture and its words", () => {
  it("match when the picture is of these words", () => {
    const { words, image } = sheet(480);
    const result = compareWords(words, 1, image);
    expect(result.verdict).toBe("match");
    expect(result.score).toBe(1);
  });

  it("don't match a picture of other lines, or one still blank lower down", () => {
    const { words, image } = sheet(480);
    expect(compareWords(words, 1, sheet(480, 5).image).verdict).toBe(
      "mismatch",
    );
    const half = image.data.slice();
    half.fill(255, 4 * width * 240);
    expect(compareWords(words, 1, { ...image, data: half }).verdict).toBe(
      "mismatch",
    );
  });

  it("is unsure, not certain, with only a few words", () => {
    const { words, image } = sheet(480);
    expect(compareWords(words.slice(0, 5), 1, image).verdict).toBe("unsure");
  });

  it("finds no ink where a word has faded away", () => {
    const { words, image } = sheet(24);
    expect(hasInk(words[0]!, 1, image)).toBe(true);
    const faded = image.data.map((value) => (value === 0 ? 240 : value));
    expect(hasInk(words[0]!, 1, { ...image, data: faded })).toBe(false);
  });
});

describe("two pictures of a scrolled page", () => {
  const { image } = sheet(960);
  const first = part(image, 0, 480);
  const second = part(image, 360, 480);
  const place = { firstTop: 0, secondTop: 360, from: 360, to: 480 };

  it("agree in the part they share, and join between lines", () => {
    const rows = compareRows(first, second, place);
    expect(judgeOverlap(rows)).toBe("match");
    const lines = Array.from({ length: 40 }, (_, line): [number, number] => [
      line * 24 + 2,
      line * 24 + 20,
    ]);
    const join = chooseJoin(rows, 360, lines, 1);
    expect(join.crossing).toBe(0);
    expect(join.near).toBe(0);
  });

  it("disagree when Chrome returns the earlier picture again", () => {
    expect(judgeOverlap(compareRows(first, first, place))).toBe("mismatch");
    expect(samePicture(fingerprint(first), fingerprint(first))).toBe(true);
    expect(samePicture(fingerprint(first), fingerprint(second))).toBe(false);
  });

  it("move the join away from a picture that changed", () => {
    const changed = { ...second, data: second.data.slice() };
    changed.data.fill(120, 4 * width * 60, 4 * width * 120);
    const rows = compareRows(first, changed, place);
    expect(chooseJoin(rows, 360, [], 1).row).toBeLessThanOrEqual(420);
  });

  it("are of one place when they agree at the join, whatever changed below", () => {
    const changed = { ...second, data: second.data.slice() };
    changed.data.fill(120, 4 * width * 60, 4 * width * 120);
    const rows = compareRows(first, changed, place);
    expect(judgeOverlap(rows)).toBe("mismatch");
    const { row } = chooseJoin(rows, 360, [], 1);
    expect(agreesAround(rows, row - 360, 1)).toBe(true);
    // Not beside what changed, nor with too little left to go by.
    expect(agreesAround(rows, 90, 1)).toBe(false);
    changed.data.fill(120, 4 * width * 30, 4 * width * 60);
    expect(agreesAround(compareRows(first, changed, place), 10, 1)).toBe(false);
  });

  it("prove nothing by agreeing only where the page is empty, or elsewhere", () => {
    const empty = {
      data: new Uint8ClampedArray(second.data.length).fill(255),
      width,
      height: 480,
    };
    expect(agreesAround(compareRows(empty, empty, place), 60, 1)).toBe(false);
    expect(agreesAround(compareRows(first, first, place), 60, 1)).toBe(false);
  });

  it("ignore a video, and are unsure about an empty overlap", () => {
    const changed = { ...second, data: second.data.slice() };
    changed.data.fill(120, 0, 4 * width * 120);
    const skip = [{ left: 0, top: 360, right: width, bottom: 480 }];
    expect(judgeOverlap(compareRows(first, changed, { ...place, skip }))).toBe(
      "unsure",
    );
  });
});

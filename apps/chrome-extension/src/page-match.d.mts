export type Pixels = {
  data: Uint8ClampedArray;
  width: number;
  height: number;
};
export type ReadWord = {
  x: number;
  y: number;
  width: number;
  height: number;
  before: string;
  block: number;
  color?: number[] | null;
};
export type Verdict = "match" | "mismatch" | "unsure";
export type Row = { differ: number; texture: number };
export function hasInk(word: ReadWord, scale: number, image: Pixels): boolean;
export function compareWords(
  words: ReadWord[],
  scale: number,
  image: Pixels,
): {
  verdict: Verdict;
  score: number | null;
  pairs: number;
  inked: number;
  ink: boolean[];
};
export function compareRows(
  first: Pixels,
  second: Pixels,
  place: {
    firstTop: number;
    secondTop: number;
    from: number;
    to: number;
    skip?: { left: number; top: number; right: number; bottom: number }[];
  },
): Row[];
export function judgeOverlap(rows: Row[]): Verdict;
export function chooseJoin(
  rows: Row[],
  from: number,
  spans: [number, number][],
  scale: number,
): { row: number; near: number; crossing: number };
export function agreesAround(
  rows: Row[],
  index: number,
  scale: number,
): boolean;
export type Print = {
  colors: Uint8Array;
  width: number;
  height: number;
  plain: boolean;
};
export function fingerprint(image: Pixels): Print;
export function samePicture(first: Print, second: Print): boolean;

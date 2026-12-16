import { expect, it } from "vitest";
import { clipDisplaySeconds } from "./clip-display-time.ts";

it.each([
  [0, 0],
  [1000, 1],
  [999, 0.999],
  [1150, 1.15],
  [9949, 9.949],
  [9950, 10],
  [9999, 10],
  [10000, 10],
  [59949, 59.949],
  [59950, 60],
  [59999, 60],
  [60000, 60],
  [69950, 70],
  [119950, 120],
  [3599950, 3600],
] as const)("normalizes only carry windows (%s ms)", (ms, seconds) => {
  expect(clipDisplaySeconds(ms)).toBe(seconds);
});

it.each([-1, -1000, NaN, Infinity, -Infinity, undefined])(
  "invalid display input %s falls back to zero",
  (ms) => {
    expect(clipDisplaySeconds(ms)).toBe(0);
  },
);

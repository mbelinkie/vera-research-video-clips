import { expect, it, vi } from "vitest";
import {
  beginRangeCommand,
  canSeek,
  commandMatches,
  convertedRangeTarget,
  eligibleOriginal,
  failLocalAttempt,
  initialAttempt,
  localAttemptUrl,
  playLocalRange,
  rangePlayable,
  restartConverted,
  retryLocalAttempt,
  seekLocalSource,
  stopLocalRange,
  type RangeCommand,
} from "./local-file-player-values.ts";

const path = "/api/projects/project/local-files/source";
const original = path + "/original";

function clock(duration: number, ranges: [number, number][] = [], start = 0) {
  let time = start;
  const seek = vi.fn((seconds: number) => {
    time = seconds;
  });
  return {
    duration,
    seek,
    get currentTime() {
      return time;
    },
    set currentTime(seconds: number) {
      seek(seconds);
    },
    tick(seconds: number) {
      time = seconds;
    },
    seekable: {
      length: ranges.length,
      start: (i: number) => ranges[i]![0],
      end: (i: number) => ranges[i]![1],
    },
    pause: vi.fn(),
    play: vi.fn(async () => {}),
  };
}

it("rechecks the exact original URL even on an existing original attempt", () => {
  const attempt = initialAttempt(original);
  for (const url of [
    original + "?x=1",
    original + "/",
    original + "#x",
    undefined,
  ]) {
    expect(eligibleOriginal(path, url)).toBeUndefined();
    expect(localAttemptUrl(path, url, attempt)).toBeUndefined();
  }
});

it("rejects invalid offsets without altering the converted attempt", () => {
  const converted = Object.freeze(
    failLocalAttempt(initialAttempt(original), 1),
  );
  for (const offsetMs of [
    -1,
    1.5,
    Infinity,
    NaN,
    Number.MAX_SAFE_INTEGER + 1,
  ]) {
    expect(
      localAttemptUrl(path, original, restartConverted(converted, offsetMs)),
    ).toBeUndefined();
  }
  expect(converted).toEqual({
    mode: "converted",
    generation: 1,
    offsetMs: 0,
    retried: false,
  });
});

it("does not retry a preview that never attempted local playback", () => {
  const initial = Object.freeze(initialAttempt());
  expect(initial).toEqual({
    mode: "preview",
    generation: 0,
    offsetMs: 0,
    retried: false,
  });
  expect(retryLocalAttempt(initial, 5, original)).toBe(initial);
  const converted = Object.freeze(
    restartConverted(failLocalAttempt(initialAttempt(original), 1), 1234),
  );
  const preview = Object.freeze(failLocalAttempt(converted, 2));
  expect(preview).toEqual({
    mode: "preview",
    generation: 3,
    offsetMs: 0,
    retried: false,
    failedAt: 2,
  });
  expect(converted.offsetMs).toBe(1234);
  expect(retryLocalAttempt(preview, 3, original)).toEqual({
    mode: "original",
    generation: 4,
    offsetMs: 0,
    retried: true,
  });
  expect(preview.failedAt).toBe(2);
});

it("includes seekable endpoints but not disjoint gaps or nonfinite times", () => {
  const media = clock(12, [
    [0, 2],
    [7, 9],
  ]);
  for (const t of [0, 2, 7, 9]) expect(canSeek(media, t)).toBe(true);
  for (const t of [-1, 2.001, 6, 9.001, NaN, Infinity, -Infinity])
    expect(canSeek(media, t)).toBe(false);
  expect(canSeek(clock(12), 0)).toBe(false);
});

it.each(["original", "converted", "preview"] as const)(
  "checks exact loaded range boundaries in %s mode",
  (mode) => {
    expect(rangePlayable(mode, { startMs: 0, endMs: 2000 }, 0, 2)).toBe(true);
    expect(rangePlayable(mode, { startMs: 0, endMs: 2001 }, 0, 2)).toBe(false);
    for (const range of [
      { startMs: 1000, endMs: 999 },
      { startMs: 1000, endMs: 1000 },
      { startMs: -1, endMs: 1000 },
      { startMs: 0, endMs: 1000.5 },
      { startMs: 0, endMs: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(rangePlayable(mode, range, 0, 2)).toBe(false);
  },
);

it("allows the exact fractional converted duration without rounding up a shorter fragment", () => {
  const range = { startMs: 10, endMs: 1011 };
  expect(rangePlayable("converted", range, 10, 1.001)).toBe(true);
  expect(rangePlayable("converted", range, 10, 1.000999)).toBe(false);
  expect(rangePlayable("converted", { ...range, endMs: 1012 }, 10, 1.001)).toBe(
    false,
  );
});

it("keeps direct duration rounding separate from strict converted duration", () => {
  const range = { startMs: 0, endMs: 1001 };
  expect(rangePlayable("original", range, 0, 1.0006)).toBe(true);
  expect(rangePlayable("preview", range, 0, 1.0006)).toBe(true);
  expect(rangePlayable("converted", range, 0, 1.0006)).toBe(false);
});

it("restarts at the exact duration, before offset or in a seekable gap", () => {
  const media = clock(2, [
    [0, 0.5],
    [1.5, 2],
  ]);
  for (const startMs of [9999, 11000, 12000]) {
    expect(
      convertedRangeTarget({ startMs, endMs: startMs + 1000 }, 10000, media),
    ).toEqual({ kind: "restart", offsetMs: startMs });
  }
  expect(
    convertedRangeTarget(
      { startMs: 10000, endMs: 11000 },
      10000,
      clock(Infinity),
    ),
  ).toEqual({ kind: "seek", seconds: 0 });
  expect(
    convertedRangeTarget({ startMs: 10500, endMs: 11000 }, 10000, clock(2)),
  ).toEqual({ kind: "restart", offsetMs: 10500 });
});

it.each(["original", "converted", "preview"] as const)(
  "stops exactly at a fractional Out in %s mode",
  (mode) => {
    const offset = mode === "converted" ? 10 : 0;
    const media = clock(2, [[0, 2]], 1.000999);
    expect(stopLocalRange(media, mode, offset, offset + 1001)).toBe(false);
    expect(media.pause).not.toHaveBeenCalled();
    expect(media.seek).not.toHaveBeenCalled();
    media.tick(1.001);
    expect(stopLocalRange(media, mode, offset, offset + 1001)).toBe(true);
    expect(media.pause).toHaveBeenCalledOnce();
    expect(media.seek).toHaveBeenCalledWith(1.001);
  },
);

it("pauses before a converted seek that throws when seekability changes", () => {
  const media = clock(4, [[0, 4]], 3);
  media.seek.mockImplementationOnce(() => {
    throw new Error("seekable changed");
  });
  expect(stopLocalRange(media, "converted", 31000, 34000)).toBe(true);
  expect(media.seek).toHaveBeenCalledWith(3);
  expect(media.pause).toHaveBeenCalledOnce();
  expect(media.pause.mock.invocationCallOrder[0]).toBeLessThan(
    media.seek.mock.invocationCallOrder[0]!,
  );
});

it("does not stop or assign a nonfinite clock", () => {
  const media = clock(2);
  for (const t of [NaN, Infinity, -Infinity]) {
    media.tick(t);
    expect(stopLocalRange(media, "original", 0, 1000)).toBe(false);
  }
  expect(media.pause).not.toHaveBeenCalled();
  expect(media.seek).not.toHaveBeenCalled();
});

it("seeks direct source boundaries and preserves time on rejection", () => {
  const media = clock(2);
  expect(seekLocalSource(media, 0)).toBe(true);
  expect(seekLocalSource(media, 2000)).toBe(true);
  media.seek.mockClear();
  for (const t of [-1, NaN, Infinity, 2001])
    expect(seekLocalSource(media, t)).toBe(false);
  expect(media.seek).not.toHaveBeenCalled();
  expect(media.currentTime).toBe(2);
});

it("seeks converted source boundaries but not fragment gaps", () => {
  const media = clock(4, [
    [0, 1],
    [2, 4],
  ]);
  for (const t of [10000, 11000, 12000, 14000])
    expect(seekLocalSource(media, t, 10000)).toBe(true);
  expect(media.seek.mock.calls).toEqual([[0], [1], [2], [4]]);
  media.seek.mockClear();
  for (const t of [9999, 11001, 11999, 14001, NaN, Infinity])
    expect(seekLocalSource(media, t, 10000)).toBe(false);
  expect(media.seek).not.toHaveBeenCalled();
  expect(media.currentTime).toBe(4);
});

it("returns the original play promise and avoids redundant seeking", async () => {
  const media = clock(2, [], 1);
  const rejected = Promise.reject(new Error("play denied"));
  media.play.mockReturnValueOnce(rejected);
  const result = playLocalRange(media, 1);
  expect(result).toBe(rejected);
  await expect(result).rejects.toThrow("play denied");
  expect(media.seek).not.toHaveBeenCalled();
  expect(media.play).toHaveBeenCalledOnce();
});

it("does not consume the older command when a newer command has the same range", () => {
  const old: RangeCommand = {
    generation: 1,
    rangeKey: "same",
    endMs: 2000,
    pending: true,
  };
  const current: RangeCommand = { ...old, generation: 2 };
  expect(commandMatches(old, current.generation, current.rangeKey)).toBe(false);
  expect(beginRangeCommand(old, 2, "same", true)).toBeUndefined();
  expect(beginRangeCommand(current, 2, "other", true)).toBeUndefined();
  expect(old.pending).toBe(true);
  expect(current.pending).toBe(true);
  expect(beginRangeCommand(current, 2, "same", true)).toBe(current);
  expect(current.pending).toBe(false);
  expect(old.pending).toBe(true);
});

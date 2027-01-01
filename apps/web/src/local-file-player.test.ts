import { expect, it, vi } from "vitest";
import {
  beginRangeCommand,
  commandMatches,
  convertedRangeTarget,
  eligibleOriginal,
  failLocalAttempt,
  initialAttempt,
  localAttemptUrl,
  originalPlayingWithoutPicture,
  playLocalRange,
  rangePlayable,
  rangePastPreview,
  restartConverted,
  retryLocalAttempt,
  seekLocalSource,
  stopLocalRange,
  type RangeCommand,
} from "./local-file-player-values.ts";

const path = "/api/projects/project/local-files/source";
const original = path + "/original";
const range = { startMs: 31000, endMs: 34000 };

it("falls back only for a playing original video with no picture", () => {
  const playing = {
    readyState: 2,
    paused: false,
    seeking: false,
    videoWidth: 0,
  };
  expect(originalPlayingWithoutPicture("original", playing)).toBe(true);
  for (const change of [
    { readyState: 0 },
    { readyState: 1 },
    { paused: true },
    { seeking: true },
    { videoWidth: 640 },
  ]) {
    expect(
      originalPlayingWithoutPicture("original", { ...playing, ...change }),
    ).toBe(false);
  }
  expect(originalPlayingWithoutPicture("converted", playing)).toBe(false);
  expect(originalPlayingWithoutPicture("preview", playing)).toBe(false);
});

function clock(duration: number, ranges: [number, number][] = []) {
  let time = 0;
  const seek = vi.fn((seconds: number) => {
    time = seconds;
  });
  return {
    duration,
    get currentTime() {
      return time;
    },
    set currentTime(seconds: number) {
      seek(seconds);
    },
    tick(seconds: number) {
      time = seconds;
    },
    seek,
    seekable: {
      length: ranges.length,
      start: (index: number) => ranges[index]![0],
      end: (index: number) => ranges[index]![1],
    },
    play: vi.fn(async () => {}),
    pause: vi.fn(),
  };
}

it("prefers original, then conversion, then preview, and retries the local chain once", () => {
  const first = initialAttempt(eligibleOriginal(path, original));
  expect(localAttemptUrl(path, original, first)).toBe(original);
  const converted = failLocalAttempt(first, 1);
  expect(converted.mode).toBe("converted");
  expect(localAttemptUrl(path, original, converted)).toBe(
    path + "/playable?start=0",
  );
  expect(retryLocalAttempt(converted, 2, original)).toBe(converted);
  const preview = failLocalAttempt(converted, 2);
  expect(preview).toMatchObject({
    mode: "preview",
    failedAt: 2,
    retried: false,
  });
  expect(localAttemptUrl(path, original, preview)).toBeUndefined();
  expect(failLocalAttempt(preview, 3)).toBe(preview);
  expect(retryLocalAttempt(preview, 2, original)).toBe(preview);
  expect(retryLocalAttempt(preview, 3)).toBe(preview);
  const retry = retryLocalAttempt(preview, 3, original);
  expect(retry).toMatchObject({ mode: "original", retried: true });
  const second = failLocalAttempt(failLocalAttempt(retry, 3), 3);
  expect(second).toMatchObject({ mode: "preview", retried: true, failedAt: 3 });
  expect(retryLocalAttempt(second, 100, original)).toBe(second);
});

it.each([undefined, "/other/original", path + "/preview"])(
  "refuses local media without the current verified original: %s",
  (url) => {
    expect(eligibleOriginal(path, url)).toBeUndefined();
    expect(initialAttempt(eligibleOriginal(path, url)).mode).toBe("preview");
    expect(
      localAttemptUrl(path, url, failLocalAttempt(initialAttempt(original), 0)),
    ).toBeUndefined();
    expect(eligibleOriginal("", "/original")).toBeUndefined();
  },
);

it("uses known full duration only for conversion, never for the preview", () => {
  expect(rangePlayable("converted", range, 0, Infinity, 40000)).toBe(true);
  expect(rangePlayable("converted", range, 0, NaN, 34000)).toBe(true);
  expect(rangePlayable("converted", range, 0, 50, 33999)).toBe(false);
  expect(rangePlayable("preview", range, 0, 30, 40000)).toBe(false);
  expect(rangePlayable("original", range, 0, 40, 40000)).toBe(true);
  expect(rangePlayable("original", range, 0, Infinity, 40000)).toBe(false);
  for (const invalid of [undefined, 0, -1, NaN, Infinity]) {
    expect(rangePlayable("converted", range, 0, Infinity, invalid)).toBe(false);
    expect(rangePlayable("converted", range, 31000, 3, invalid)).toBe(true);
    expect(rangePlayable("converted", range, 31001, 3, invalid)).toBe(false);
    expect(rangePlayable("converted", range, 31000, 2.999, invalid)).toBe(
      false,
    );
  }
  for (const invalid of [
    { startMs: -1, endMs: 34000 },
    { startMs: 1, endMs: 1 },
    { startMs: NaN, endMs: 2 },
    { startMs: 1.5, endMs: 2 },
    { startMs: 1, endMs: Infinity },
  ]) {
    expect(rangePlayable("converted", invalid, 0, 40, 40000)).toBe(false);
  }
});

it("restarts at 31 seconds, plays from relative zero and pauses at relative Out without seeking absolute time", async () => {
  const old = clock(4);
  const target = convertedRangeTarget(range, 0, old);
  expect(target).toEqual({ kind: "restart", offsetMs: 31000 });
  const converted = failLocalAttempt(initialAttempt(original), 1);
  const next = restartConverted(converted, range.startMs);
  expect(localAttemptUrl(path, original, next)).toBe(
    path + "/playable?start=31",
  );
  const media = clock(Infinity);
  await playLocalRange(media, 0);
  expect(media.play).toHaveBeenCalledOnce();
  expect(media.seek).not.toHaveBeenCalled();
  media.tick(2.999);
  expect(stopLocalRange(media, "converted", 31000, 34000)).toBe(false);
  expect(media.pause).not.toHaveBeenCalled();
  media.tick(3.1);
  expect(stopLocalRange(media, "converted", 31000, 34000)).toBe(true);
  expect(media.pause).toHaveBeenCalledOnce();
  expect(media.seek).not.toHaveBeenCalled();
  expect(convertedRangeTarget(range, 31000, media)).toEqual({
    kind: "restart",
    offsetMs: 31000,
  });
  const repeat = restartConverted(next, range.startMs);
  expect(repeat.generation).toBe(next.generation + 1);
  expect(localAttemptUrl(path, original, repeat)).toBe(
    localAttemptUrl(path, original, next),
  );
  expect(localAttemptUrl(path, original, restartConverted(next, 31234))).toBe(
    path + "/playable?start=31.234",
  );
});

it("seeks only within a seekable fragment and preserves direct original/preview range behavior", async () => {
  const media = clock(9, [[0, 9]]);
  expect(convertedRangeTarget(range, 30000, media)).toEqual({
    kind: "seek",
    seconds: 1,
  });
  await playLocalRange(media, 1);
  expect(media.seek).toHaveBeenLastCalledWith(1);
  media.tick(4.1);
  expect(stopLocalRange(media, "converted", 30000, 34000)).toBe(true);
  expect(media.seek).toHaveBeenLastCalledWith(4);
  expect(seekLocalSource(media, 32000, 30000)).toBe(true);
  expect(media.seek).toHaveBeenLastCalledWith(2);
  expect(seekLocalSource(media, 29000, 30000)).toBe(false);
  expect(seekLocalSource(media, 41000, 30000)).toBe(false);
  expect(seekLocalSource(clock(Infinity), 32000, 30000)).toBe(false);
  for (const mode of ["original", "preview"] as const) {
    const direct = clock(40);
    expect(seekLocalSource(direct, 31000)).toBe(true);
    await playLocalRange(direct, 31);
    direct.tick(34.1);
    expect(stopLocalRange(direct, mode, 0, 34000)).toBe(true);
    expect(direct.seek).toHaveBeenLastCalledWith(34);
  }
});

it("consumes only the current pending range once, ignoring stale element, generation and item events", () => {
  const intent: RangeCommand = {
    generation: 2,
    rangeKey: "item-A:31-34",
    endMs: 34000,
    pending: true,
  };
  expect(beginRangeCommand(intent, 1, intent.rangeKey, true)).toBeUndefined();
  expect(beginRangeCommand(intent, 2, "item-B:31-34", true)).toBeUndefined();
  expect(beginRangeCommand(intent, 2, intent.rangeKey, false)).toBeUndefined();
  expect(
    beginRangeCommand(undefined, 2, intent.rangeKey, true),
  ).toBeUndefined();
  expect(intent.pending).toBe(true);
  expect(beginRangeCommand(intent, 2, intent.rangeKey, true)).toBe(intent);
  expect(intent.pending).toBe(false);
  expect(beginRangeCommand(intent, 2, intent.rangeKey, true)).toBeUndefined();
  expect(commandMatches(intent, 3, intent.rangeKey)).toBe(false);
  expect(commandMatches(undefined, 2, intent.rangeKey)).toBe(false);
});

it("a range is past the shared preview only when a loaded preview ends before it (#827)", () => {
  const past = (
    mode: Parameters<typeof rangePastPreview>[0],
    seconds: number,
    from = range,
  ) => rangePastPreview(mode, from, seconds);
  expect(past("preview", 15)).toBe(true);
  // It starts within the preview and runs out of it.
  expect(past("preview", 15, { startMs: 14_000, endMs: 15_001 })).toBe(true);
  expect(past("preview", 15, { startMs: 14_000, endMs: 15_000 })).toBe(false);
  expect(past("preview", 34)).toBe(false);
  for (const unknown of [NaN, Infinity, 0])
    expect(past("preview", unknown)).toBe(false);
  expect(past("original", 15)).toBe(false);
  expect(past("converted", 15)).toBe(false);
  // Any such range is one that cannot be played.
  expect(rangePlayable("preview", range, 0, 15)).toBe(false);
});

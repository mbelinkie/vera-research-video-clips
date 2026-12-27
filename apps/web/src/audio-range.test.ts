import { describe, expect, it } from "vitest";
import {
  audioPointerTime,
  audioBarsPath,
  audioRangeView,
  audioWindow,
  moveAudioBound,
  validAudioRange,
} from "./audio-range.ts";
describe("Sound range and viewport", () => {
  it("keeps exact integer boundaries independent of a zoomed viewport", () => {
    const duration = 1800000;
    const selection = { startMs: 910001, endMs: 915012 };
    const view = audioWindow(duration, 10000, 912000);
    expect(view).toEqual({ startMs: 907000, endMs: 917000 });
    expect(audioPointerTime(view, 50, 0, 100)).toBe(912000);
    expect(audioPointerTime(view, -10, 0, 100)).toBe(view.startMs);
    expect(audioPointerTime(view, 110, 0, 100)).toBe(view.endMs);
    expect(moveAudioBound(selection, "startMs", 999999, duration)).toEqual({
      startMs: 915011,
      endMs: 915012,
    });
    expect(moveAudioBound(selection, "endMs", -1, duration)).toEqual({
      startMs: 910001,
      endMs: 910002,
    });
    expect(validAudioRange(selection, duration)).toBe(true);
    expect(
      validAudioRange({ ...selection, endMs: duration + 1 }, duration),
    ).toBe(false);
    expect(validAudioRange({ ...selection, startMs: NaN }, duration)).toBe(
      false,
    );
  });
  it("pans at the ends without shrinking or fabricating peak resolution", () => {
    const duration = 1800000;
    expect(audioWindow(duration, 60000, 0)).toEqual({
      startMs: 0,
      endMs: 60000,
    });
    expect(audioWindow(duration, 60000, duration)).toEqual({
      startMs: 1740000,
      endMs: duration,
    });
  });
  it("opens on about a minute around a selection", () => {
    const duration = 1800000;
    expect(audioRangeView({ startMs: 70400, endMs: 77200 }, duration)).toEqual({
      startMs: 50000,
      endMs: 110000,
    });
    expect(audioRangeView({ startMs: 1000, endMs: 3000 }, duration)).toEqual({
      startMs: 0,
      endMs: 60000,
    });
    expect(audioRangeView({ startMs: 0, endMs: duration }, duration)).toEqual({
      startMs: 0,
      endMs: duration,
    });
    expect(audioRangeView({ startMs: 2000, endMs: 4000 }, 12000)).toEqual({
      startMs: 0,
      endMs: 12000,
    });
  });
  it("draws one thin bar every 3 px from the stored peaks alone", () => {
    const duration = 1800000;
    const minute = { startMs: 50000, endMs: 110000 };
    const heights = (peaks: readonly number[], window = minute) =>
      [
        ...audioBarsPath(peaks, duration, window, 388, 100).matchAll(
          /M(\d+) ([\d.]+)V([\d.]+)/gu,
        ),
      ].map((bar) => [Number(bar[1]), Number(bar[3]) - Number(bar[2])]);
    const detail = Array.from({ length: 16384 }, (_, i) => (i % 17) / 16);
    const bars = heights(detail);
    expect(bars).toHaveLength(129);
    expect(bars.slice(0, 3).map(([x]) => x)).toEqual([1, 4, 7]);
    // A minute of a half-hour sound still rises and falls bar by bar.
    expect(
      new Set(bars.map(([, height]) => Math.round(height!))).size,
    ).toBeGreaterThan(10);
    // An older sound's 256 peaks repeat; nothing between them is made up.
    const coarse = Array.from({ length: 256 }, (_, i) => (i % 2 ? 0.25 : 0.75));
    expect(
      new Set(heights(coarse).map(([, height]) => Math.round(height!))),
    ).toEqual(new Set([23, 69]));
    expect(heights(detail, { startMs: 0, endMs: duration })).toHaveLength(129);
    expect(audioBarsPath([], duration, minute, 388, 100)).toBe("");
  });
});

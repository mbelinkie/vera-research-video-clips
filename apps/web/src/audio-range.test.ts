import { describe, expect, it } from "vitest";
import {
  audioPointerTime,
  audioVisiblePeaks,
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
    const peaks = Array.from({ length: 256 }, (_, i) => i / 256);
    const bins = audioVisiblePeaks(peaks, duration, {
      startMs: 1000000,
      endMs: 1001000,
    });
    expect(bins.length).toBeLessThanOrEqual(2);
    expect(bins.reduce((sum, bin) => sum + bin.width, 0)).toBeCloseTo(100);
    expect(bins.every((bin) => bin.peak === peaks[bin.index])).toBe(true);
  });
});

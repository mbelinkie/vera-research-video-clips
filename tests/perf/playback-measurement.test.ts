import { describe, expect, it } from "vitest";
import { SAMPLE_COUNT } from "./measurement.ts";
import {
  distribution,
  summarizePlayback,
  type PlaybackSample,
} from "./playback-measurement.ts";

const sample = (): PlaybackSample => ({
  openMs: 400,
  switchMs: 410,
  seekMs: [10, 20, 30],
  findMs: 40,
  highlightMs: Array(12).fill(50),
  providerIntervalsMs: Array(11).fill(250),
  idleFramesMs: Array(60).fill(16.7),
  activeFramesMs: Array(60).fill(16.7),
  idleLongTasksMs: [],
  activeLongTasksMs: [55],
});
const rows = () => Array.from({ length: SAMPLE_COUNT }, sample);

describe("active playback budget", () => {
  it("keeps raw distribution tails rather than just averages", () => {
    expect(distribution([10, 2, 4, 6])).toEqual({
      count: 4,
      p50: 5,
      p95: 10,
      worst: 10,
    });
    expect(summarizePlayback(rows())).toMatchObject({
      passed: true,
      providerIntervals: { p95: 250 },
      highlight: { p95: 50 },
      activeLongTasks: { count: 5 },
      idleLongTasks: { count: 0 },
    });
  });
  it("rejects sustained slowdown, without conflating provider cadence with UI paint", () => {
    const slow = rows();
    slow[0]!.highlightMs.fill(250);
    slow[0]!.seekMs.fill(120);
    slow[0]!.findMs = 200;
    slow[0]!.activeFramesMs.fill(100);
    const report = summarizePlayback(slow);
    expect(report.passed).toBe(false);
    expect(
      report.targets
        .filter((target) => !target.pass)
        .map((target) => target.metric),
    ).toEqual([
      "seek intent p95",
      "Find paint p95",
      "reported position to highlight p95",
      "active frame p95",
    ]);
    expect(report.providerIntervals.p95).toBe(250);
  });
  it("rejects missing, short or invalid samples", () => {
    expect(() => summarizePlayback(rows().slice(1))).toThrow(/five/);
    const short = rows();
    short[0]!.highlightMs = [1];
    expect(() => summarizePlayback(short)).toThrow(/Incomplete/);
    const bad = rows();
    bad[0]!.findMs = NaN;
    expect(() => summarizePlayback(bad)).toThrow(/invalid/);
  });
});

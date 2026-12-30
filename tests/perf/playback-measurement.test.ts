import { describe, expect, it } from "vitest";
import { SAMPLE_COUNT } from "./measurement.ts";
import {
  distribution,
  providerCadence,
  SCROLL_ROUNDS,
  summarizePlayback,
  summarizeScroll,
  type PlaybackSample,
  type ScrollSample,
} from "./playback-measurement.ts";

const providerWindow = (media: string) => ({
  start: 0,
  end: 3250,
  polls: Array.from({ length: 12 }, (_, i) => ({ media, at: (i + 1) * 250 })),
});
const sample = (): PlaybackSample => ({
  openMs: 400,
  switchMs: 410,
  openWholeMs: 450,
  switchWholeMs: 460,
  seekMs: [10, 20, 30],
  findMs: 40,
  highlightMs: Array(12).fill(50),
  providerWindows: {
    active: providerWindow("first"),
    switched: providerWindow("second"),
  },
  switchedFramesMs: Array(60).fill(16.7),
  switchedLongTasksMs: [],
  idleFramesMs: Array(60).fill(16.7),
  activeFramesMs: Array(60).fill(16.7),
  idleLongTasksMs: [],
  activeLongTasksMs: [55],
  afterLog: { transcriptReads: 1, transcriptDownloads: 0 },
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
      providerActive: { intervals: { p95: 250 } },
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
    expect(report.providerActive.intervals.p95).toBe(250);
  });
  it("retains an interaction stall outside the paint probe and rejects switched frame slowdown", () => {
    const stalled = rows();
    const window = stalled[0]!.providerWindows.active;
    for (const poll of window.polls.slice(5)) poll.at += 1200;
    window.end += 1200;
    expect(providerCadence(window).intervals).toContain(1450);
    stalled[0]!.switchedFramesMs.fill(100);
    const report = summarizePlayback(stalled);
    expect(report.providerActive.intervals.worst).toBe(1450);
    expect(report.highlight.p95).toBe(50);
    expect(report.providerSwitched.intervals.worst).toBe(250);
    expect(
      report.targets.find((t) => t.metric === "switched active frame p95")
        ?.pass,
    ).toBe(false);
  });
  it("rejects even one freeze in either playback window and passes when restored", () => {
    for (const key of ["activeLongTasksMs", "switchedLongTasksMs"] as const) {
      const stalled = rows();
      stalled[0]![key].push(719);
      const report = summarizePlayback(stalled);
      expect(report.passed).toBe(false);
      expect(report.targets.filter((target) => !target.pass)).toEqual([
        {
          metric: "active or switched long task worst",
          actual: 719,
          limit: 500,
          pass: false,
        },
      ]);
      stalled[0]![key].pop();
      expect(summarizePlayback(stalled).passed).toBe(true);
      stalled[0]![key].push(500);
      expect(summarizePlayback(stalled).passed).toBe(false);
    }
  });
  it("rejects a transcript download after logging a clip, and a window that missed the refresh", () => {
    const downloaded = rows();
    downloaded[0]!.afterLog.transcriptDownloads = 1;
    const report = summarizePlayback(downloaded);
    expect(report.passed).toBe(false);
    expect(report.targets.filter((target) => !target.pass)).toEqual([
      {
        metric: "transcript downloads after logging a clip",
        actual: 1,
        limit: 1,
        pass: false,
      },
    ]);
    const missed = rows();
    missed[0]!.afterLog.transcriptReads = 0;
    expect(() => summarizePlayback(missed)).toThrow(/refresh evidence/);
  });
  it("fails when opening or switching reaches its limit", () => {
    for (const [key, metric, limit] of [
      ["openMs", "saved open p50", 550],
      ["switchMs", "saved switch p50", 500],
    ] as const) {
      const slow = rows();
      for (const row of slow.slice(0, 3)) row[key] = limit;
      const report = summarizePlayback(slow);
      expect(report.passed).toBe(false);
      expect(report.targets.filter((target) => !target.pass)).toEqual([
        { metric, actual: limit, limit, pass: false },
      ]);
      // The median of five decides, so two slow samples do not.
      slow[0]![key] = limit - 1;
      expect(summarizePlayback(slow).passed).toBe(true);
    }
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

describe("scrolling while playback advances", () => {
  const scrollRows = () =>
    Array.from({ length: SCROLL_ROUNDS }, (): ScrollSample => ({
      wheels: 14,
      wheelMs: Array(14).fill(30),
      highlightMs: Array(88).fill(30),
      framesMs: Array(60).fill(16.7),
      longTasksMs: [],
      providerWindow: providerWindow("first"),
    }));
  it("rejects a slow wheel, highlight, frame or single freeze, and passes when restored", () => {
    expect(summarizeScroll(scrollRows()).passed).toBe(true);
    for (const [metric, slow] of [
      ["wheel to moved text p95", { wheelMs: Array(14).fill(160) }],
      [
        "reported position to highlight p95",
        { highlightMs: Array(88).fill(160) },
      ],
      [
        "scroll frame p95",
        { framesMs: [...Array(50).fill(16), ...Array(10).fill(50)] },
      ],
      ["scroll long task worst", { longTasksMs: [500] }],
    ] as const) {
      const stalled = scrollRows();
      Object.assign(stalled[0]!, slow);
      const report = summarizeScroll(stalled);
      expect(report.passed).toBe(false);
      expect(
        report.targets.filter((t) => !t.pass).map((t) => t.metric),
      ).toEqual([metric]);
    }
  });
  it("rejects missing rounds, unanswered wheels and too few reports", () => {
    expect(() => summarizeScroll(scrollRows().slice(1))).toThrow(/round/);
    for (const missing of [
      { wheelMs: Array(13).fill(30) },
      { highlightMs: Array(20).fill(30) },
    ]) {
      const short = scrollRows();
      Object.assign(short[0]!, missing);
      expect(() => summarizeScroll(short)).toThrow(/Incomplete scroll/);
    }
  });
});

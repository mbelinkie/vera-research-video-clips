/** #694, independent of the existing #450 budget and receipt. */
import { SAMPLE_COUNT } from "./measurement.ts";

export type ProviderPoll = { media: string; at: number };
export type ProviderWindow = {
  start: number;
  end: number;
  polls: ProviderPoll[];
};

// Every advancing poll is recorded independently of paint probes. Report
// boundary gaps separately so a stall at the end of a window is visible.
export function providerCadence(window: ProviderWindow) {
  const { start, end, polls } = window;
  if (
    !Number.isFinite(start) ||
    !Number.isFinite(end) ||
    end <= start ||
    polls.length < 8 ||
    polls.some(
      (poll, i) =>
        !Number.isFinite(poll.at) ||
        poll.at < start ||
        poll.at > end ||
        poll.media !== polls[0]!.media ||
        (i > 0 && poll.at <= polls[i - 1]!.at),
    )
  )
    throw new Error("Incomplete or invalid provider window");
  return {
    intervals: polls.slice(1).map((poll, i) => poll.at - polls[i]!.at),
    boundaryGaps: [polls[0]!.at - start, end - polls.at(-1)!.at],
  };
}

export type PlaybackSample = {
  openMs: number;
  switchMs: number;
  /** From the same click until the last word is in the page too. Reported only:
   * the first words are drawn before the rest (#777). */
  openWholeMs: number;
  switchWholeMs: number;
  seekMs: number[];
  findMs: number;
  highlightMs: number[];
  providerWindows: { active: ProviderWindow; switched: ProviderWindow };
  switchedFramesMs: number[];
  switchedLongTasksMs: number[];
  idleFramesMs: number[];
  activeFramesMs: number[];
  idleLongTasksMs: number[];
  activeLongTasksMs: number[];
  /** Transcript requests caused by logging a clip, inside the active window. */
  afterLog: { transcriptReads: number; transcriptDownloads: number };
};

export function distribution(values: readonly number[]) {
  if (!values.length || values.some((v) => !Number.isFinite(v) || v < 0))
    throw new Error("Missing or invalid playback timing");
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return {
    count: sorted.length,
    p50:
      sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2,
    p95: sorted[Math.ceil(sorted.length * 0.95) - 1]!,
    worst: sorted.at(-1)!,
  };
}

export function summarizePlayback(samples: readonly PlaybackSample[]) {
  if (samples.length !== SAMPLE_COUNT)
    throw new Error("Expected five complete playback samples");
  for (const sample of samples) {
    if (
      sample.seekMs.length < 3 ||
      sample.highlightMs.length < 8 ||
      sample.idleFramesMs.length < 10 ||
      sample.activeFramesMs.length < 10 ||
      sample.switchedFramesMs.length < 10
    )
      throw new Error("Incomplete sustained playback evidence");
    // Without this the window can close before the refresh it must cover.
    const { transcriptReads, transcriptDownloads } = sample.afterLog;
    if (
      !Number.isInteger(transcriptReads) ||
      !Number.isInteger(transcriptDownloads) ||
      transcriptReads < 1 ||
      transcriptDownloads < 0 ||
      transcriptDownloads > transcriptReads
    )
      throw new Error("Incomplete refresh evidence after logging a clip");
    for (const timings of [
      sample.idleLongTasksMs,
      sample.activeLongTasksMs,
      sample.switchedLongTasksMs,
    ])
      if (timings.some((v) => !Number.isFinite(v) || v < 50))
        throw new Error("Invalid long-task evidence");
  }
  const seek = distribution(samples.flatMap((s) => s.seekMs));
  const find = distribution(samples.map((s) => s.findMs));
  const highlight = distribution(samples.flatMap((s) => s.highlightMs));
  const open = distribution(samples.map((s) => s.openMs));
  const switchVideo = distribution(samples.map((s) => s.switchMs));
  const openWhole = distribution(samples.map((s) => s.openWholeMs));
  const switchWhole = distribution(samples.map((s) => s.switchWholeMs));
  const idleFrames = distribution(samples.flatMap((s) => s.idleFramesMs));
  const activeFrames = distribution(samples.flatMap((s) => s.activeFramesMs));
  const switchedFrames = distribution(
    samples.flatMap((s) => s.switchedFramesMs),
  );
  const cadence = (name: "active" | "switched") => {
    const windows = samples.map((s) =>
      providerCadence(s.providerWindows[name]),
    );
    return {
      intervals: distribution(windows.flatMap((w) => w.intervals)),
      boundaryGaps: distribution(windows.flatMap((w) => w.boundaryGaps)),
    };
  };
  const providerActive = cadence("active");
  const providerSwitched = cadence("switched");
  const switchedLongTasks = samples.flatMap((s) => s.switchedLongTasksMs);
  const idleLongTasks = samples.flatMap((s) => s.idleLongTasksMs);
  const activeLongTasks = samples.flatMap((s) => s.activeLongTasksMs);
  // #694's explicit targets. Frame thresholds are one and two 60-Hz
  // frame intervals with rounding allowance. Provider cadence is reported
  // separately; it must not be counted against the highlight latency.
  const targets = [
    // Medians of five opens and five switches of a three-hour transcript.
    // Open paints on a frame boundary and hosted runners reach 515 ms (#1236).
    { metric: "saved open p50", actual: open.p50, limit: 550 },
    { metric: "saved switch p50", actual: switchVideo.p50, limit: 500 },
    {
      metric: "active or switched long task worst",
      actual: [...activeLongTasks, ...switchedLongTasks].reduce(
        (worst, duration) => Math.max(worst, duration),
        0,
      ),
      limit: 500,
    },
    // Independent of machine speed: the unchanged transcript stays loaded.
    {
      metric: "transcript downloads after logging a clip",
      actual: samples.reduce(
        (total, s) => total + s.afterLog.transcriptDownloads,
        0,
      ),
      limit: 1,
    },
    { metric: "seek intent p95", actual: seek.p95, limit: 100 },
    { metric: "Find paint p95", actual: find.p95, limit: 150 },
    {
      metric: "reported position to highlight p95",
      actual: highlight.p95,
      limit: 150,
    },
    { metric: "active frame p50", actual: activeFrames.p50, limit: 20 },
    { metric: "active frame p95", actual: activeFrames.p95, limit: 34 },
    {
      metric: "switched active frame p50",
      actual: switchedFrames.p50,
      limit: 20,
    },
    {
      metric: "switched active frame p95",
      actual: switchedFrames.p95,
      limit: 34,
    },
  ].map((row) => ({ ...row, pass: row.actual < row.limit }));
  return {
    open,
    switchVideo,
    openWhole,
    switchWhole,
    seek,
    find,
    highlight,
    idleFrames,
    activeFrames,
    switchedFrames,
    providerActive,
    providerSwitched,
    switchedLongTasks: {
      count: switchedLongTasks.length,
      distribution: switchedLongTasks.length
        ? distribution(switchedLongTasks)
        : null,
    },
    idleLongTasks: {
      count: idleLongTasks.length,
      distribution: idleLongTasks.length ? distribution(idleLongTasks) : null,
    },
    activeLongTasks: {
      count: activeLongTasks.length,
      distribution: activeLongTasks.length
        ? distribution(activeLongTasks)
        : null,
    },
    targets,
    passed: targets.every((target) => target.pass),
  };
}

/** Fresh browser contexts for the hand-scroll and edge-crossing scenario. */
export const SCROLL_ROUNDS = 2;

export type ScrollSample = {
  /** Wheel turns sent, and wheel-to-painted-movement for each. */
  wheels: number;
  wheelMs: number[];
  /** Reported position to highlight, on screen or where the reader left it. */
  highlightMs: number[];
  framesMs: number[];
  longTasksMs: number[];
  providerWindow: ProviderWindow;
};

/** The same limits as active playback, over scrolling while it advances. */
export function summarizeScroll(samples: readonly ScrollSample[]) {
  if (samples.length !== SCROLL_ROUNDS)
    throw new Error("Expected every complete scroll round");
  for (const sample of samples) {
    if (
      sample.wheels < 14 ||
      sample.wheelMs.length !== sample.wheels ||
      sample.highlightMs.length < 80 ||
      sample.framesMs.length < 10
    )
      throw new Error("Incomplete scroll evidence");
    if (sample.longTasksMs.some((v) => !Number.isFinite(v) || v < 50))
      throw new Error("Invalid long-task evidence");
  }
  const wheel = distribution(samples.flatMap((s) => s.wheelMs));
  const highlight = distribution(samples.flatMap((s) => s.highlightMs));
  const frames = distribution(samples.flatMap((s) => s.framesMs));
  const provider = distribution(
    samples.flatMap((s) => providerCadence(s.providerWindow).intervals),
  );
  const longTasks = samples.flatMap((s) => s.longTasksMs);
  const targets = [
    { metric: "wheel to moved text p95", actual: wheel.p95, limit: 150 },
    {
      metric: "reported position to highlight p95",
      actual: highlight.p95,
      limit: 150,
    },
    { metric: "scroll frame p50", actual: frames.p50, limit: 20 },
    { metric: "scroll frame p95", actual: frames.p95, limit: 34 },
    {
      metric: "scroll long task worst",
      actual: Math.max(0, ...longTasks),
      limit: 500,
    },
  ].map((row) => ({ ...row, pass: row.actual < row.limit }));
  return {
    wheel,
    highlight,
    frames,
    provider,
    longTasks: {
      count: longTasks.length,
      distribution: longTasks.length ? distribution(longTasks) : null,
    },
    targets,
    passed: targets.every((target) => target.pass),
  };
}

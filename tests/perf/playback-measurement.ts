/** #694, independent of the existing #450 budget and receipt. */
import { SAMPLE_COUNT } from "./measurement.ts";

export type PlaybackSample = {
  openMs: number;
  switchMs: number;
  seekMs: number[];
  findMs: number;
  highlightMs: number[];
  providerIntervalsMs: number[];
  idleFramesMs: number[];
  activeFramesMs: number[];
  idleLongTasksMs: number[];
  activeLongTasksMs: number[];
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
      sample.providerIntervalsMs.length < 7 ||
      sample.idleFramesMs.length < 10 ||
      sample.activeFramesMs.length < 10
    )
      throw new Error("Incomplete sustained playback evidence");
    for (const timings of [sample.idleLongTasksMs, sample.activeLongTasksMs])
      if (timings.some((v) => !Number.isFinite(v) || v < 50))
        throw new Error("Invalid long-task evidence");
  }
  const seek = distribution(samples.flatMap((s) => s.seekMs));
  const find = distribution(samples.map((s) => s.findMs));
  const highlight = distribution(samples.flatMap((s) => s.highlightMs));
  const open = distribution(samples.map((s) => s.openMs));
  const switchVideo = distribution(samples.map((s) => s.switchMs));
  const idleFrames = distribution(samples.flatMap((s) => s.idleFramesMs));
  const activeFrames = distribution(samples.flatMap((s) => s.activeFramesMs));
  const providerIntervals = distribution(
    samples.flatMap((s) => s.providerIntervalsMs),
  );
  const idleLongTasks = samples.flatMap((s) => s.idleLongTasksMs);
  const activeLongTasks = samples.flatMap((s) => s.activeLongTasksMs);
  // #694's explicit targets. Frame thresholds are one and two 60-Hz
  // frame intervals with rounding allowance. Provider cadence is reported
  // separately; it must not be counted against the highlight latency.
  const targets = [
    { metric: "saved open p50", actual: open.p50, limit: 500 },
    { metric: "saved switch p50", actual: switchVideo.p50, limit: 500 },
    { metric: "seek intent p95", actual: seek.p95, limit: 100 },
    { metric: "Find paint p95", actual: find.p95, limit: 150 },
    {
      metric: "reported position to highlight p95",
      actual: highlight.p95,
      limit: 150,
    },
    { metric: "active frame p50", actual: activeFrames.p50, limit: 20 },
    { metric: "active frame p95", actual: activeFrames.p95, limit: 34 },
  ].map((row) => ({ ...row, pass: row.actual < row.limit }));
  return {
    open,
    switchVideo,
    seek,
    find,
    highlight,
    idleFrames,
    activeFrames,
    providerIntervals,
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

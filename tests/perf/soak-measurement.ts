export const SOAK_CYCLES = 100;
export const SAMPLE_CYCLES = [1, 5, 10, 25, 50, 75, 95, 100] as const;
export const WARM_CYCLES = [6, 7, 8, 9, 10] as const;
export const END_CYCLES = [96, 97, 98, 99, 100] as const;

export type SoakCounters = {
  timeouts: number;
  intervals: number;
  urls: number;
  createdUrls: number;
  revokedUrls: number;
  players: number;
  createdPlayers: number;
  destroyedPlayers: number;
  playerReads: number;
  plays: number;
  pauses: number;
};

export type SoakSample = SoakCounters & {
  cycle: number;
  documents: number;
  nodes: number;
  listeners: number;
  heapBytes: number | null;
  pendingRequests: number;
};

export type SoakTiming = {
  cycle: number;
  openMs: number;
  findMs: number;
  libraryMs: number;
};

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)]!;
}

/** Fixed, independent warm/late windows; never update limits from a failed run. */
export function compareSoak(samples: SoakSample[], timings: SoakTiming[]) {
  if (
    samples.length !== SAMPLE_CYCLES.length ||
    samples.some((sample, i) => sample.cycle !== SAMPLE_CYCLES[i]) ||
    timings.length !== SOAK_CYCLES ||
    timings.some(
      (timing, i) =>
        timing.cycle !== i + 1 ||
        [timing.openMs, timing.findMs, timing.libraryMs].some(
          (ms) => !Number.isFinite(ms) || ms <= 0,
        ),
    )
  )
    throw new Error("Incomplete or invalid soak receipt");
  const warm = samples.find((sample) => sample.cycle === 10)!;
  const steady = samples.filter((sample) => sample.cycle >= 25);
  const failures: string[] = [];
  for (const sample of samples) {
    if (
      sample.urls !== 0 ||
      sample.createdUrls !== sample.revokedUrls ||
      sample.players !== 0 ||
      sample.createdPlayers !== sample.destroyedPlayers ||
      sample.plays < sample.cycle ||
      sample.pauses < sample.cycle ||
      sample.createdUrls < sample.cycle ||
      sample.createdPlayers < sample.cycle ||
      sample.pendingRequests !== 0
    )
      failures.push(
        `cycle ${sample.cycle}: unbalanced lifecycle or missing workload`,
      );
  }
  // Allow small fixed transient variance for browser/React infrastructure,
  // not per-cycle growth. Native DOM counters also include detached nodes.
  const limits = {
    documents: 1,
    nodes: 150,
    listeners: 30,
    timeouts: 2,
    intervals: 0,
  };
  for (const sample of steady) {
    for (const key of Object.keys(limits) as (keyof typeof limits)[]) {
      if (sample[key] > warm[key] + limits[key])
        failures.push(
          `cycle ${sample.cycle}: ${key} grew from ${warm[key]} to ${sample[key]}`,
        );
    }
  }
  const heap = steady.map((sample) => sample.heapBytes);
  // Comparable forced-GC heap is diagnostic, not a raw equality assertion.
  // Only flag persistent substantial growth across the final two samples.
  if (
    warm.heapBytes !== null &&
    heap
      .slice(-2)
      .every(
        (bytes) => bytes !== null && bytes > warm.heapBytes! * 1.5 + 2_000_000,
      )
  )
    failures.push("Persistent post-GC heap growth");
  const latency = (["openMs", "findMs", "libraryMs"] as const).map((key) => {
    const start = median(WARM_CYCLES.map((cycle) => timings[cycle - 1]![key]));
    const end = median(END_CYCLES.map((cycle) => timings[cycle - 1]![key]));
    const limit = start * 1.5 + 100;
    if (end > limit)
      failures.push(`${key} median grew from ${start} to ${end}`);
    return { key, start, end, limit };
  });
  return { failures, latency, warm, steady };
}

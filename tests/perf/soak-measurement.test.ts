import { expect, test } from "vitest";
import {
  compareSoak,
  SAMPLE_CYCLES,
  SOAK_CYCLES,
  type SoakSample,
  type SoakTiming,
} from "./soak-measurement.ts";

function receipt(): { samples: SoakSample[]; timings: SoakTiming[] } {
  return {
    samples: SAMPLE_CYCLES.map((cycle) => ({
      cycle,
      documents: 1,
      nodes: 500,
      listeners: 100,
      heapBytes: 10_000_000,
      pendingRequests: 0,
      timeouts: 1,
      intervals: 1,
      urls: 0,
      createdUrls: cycle,
      revokedUrls: cycle,
      players: 0,
      createdPlayers: cycle,
      destroyedPlayers: cycle,
      playerReads: cycle,
      plays: cycle,
      pauses: cycle,
    })),
    timings: Array.from({ length: SOAK_CYCLES }, (_, i) => ({
      cycle: i + 1,
      openMs: 100,
      findMs: 100,
      libraryMs: 100,
    })),
  };
}

test("complete balanced workload tolerates modest noise and unavailable GC", () => {
  const { samples, timings } = receipt();
  samples.at(-1)!.heapBytes = null;
  samples.at(-1)!.nodes += 10;
  expect(compareSoak(samples, timings).failures).toEqual([]);
});

test("rejects partial receipts, skipped operations and retained resources", () => {
  const { samples, timings } = receipt();
  expect(() => compareSoak(samples.slice(1), timings)).toThrow("Incomplete");
  const last = samples.at(-1)!;
  last.urls = 1;
  last.players = 1;
  last.pendingRequests = 1;
  last.plays = 0;
  last.intervals++;
  last.listeners += 31;
  last.nodes += 151;
  expect(compareSoak(samples, timings).failures).toEqual([
    expect.stringContaining("unbalanced"),
    expect.stringContaining("nodes"),
    expect.stringContaining("listeners"),
    expect.stringContaining("intervals"),
  ]);
});

test("detects persistent heap growth and steady latency degradation, not one spike", () => {
  const { samples, timings } = receipt();
  samples.at(-1)!.heapBytes = 30_000_000;
  timings.at(-1)!.findMs = 1000;
  expect(compareSoak(samples, timings).failures).toEqual([]);
  samples.at(-2)!.heapBytes = 30_000_000;
  for (const timing of timings.slice(-5)) timing.findMs = 1000;
  expect(compareSoak(samples, timings).failures).toEqual([
    "Persistent post-GC heap growth",
    expect.stringContaining("findMs median"),
  ]);
});

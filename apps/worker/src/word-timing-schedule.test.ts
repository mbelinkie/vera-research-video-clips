import { describe, expect, it } from "vitest";

import {
  createClipTimingSchedule,
  lastTimingStart,
} from "./word-timing-schedule.ts";

// Local times, as the schedule reads them.
const at = (day: number, hour: number, minute = 0) =>
  new Date(2026, 11, day, hour, minute);
const ask = (now: Date, freeMemory = 60, load = 0.1) =>
  createClipTimingSchedule({
    now: () => now,
    freeMemoryPercent: async () => freeMemory,
    loadPerCore: () => load,
  })();

describe("when logged clips are timed", () => {
  it("counts from the latest 4 am", () => {
    expect(lastTimingStart(at(29, 3, 59))).toEqual(at(28, 4));
    expect(lastTimingStart(at(29, 4))).toEqual(at(29, 4));
    expect(lastTimingStart(at(29, 23))).toEqual(at(29, 4));
  });

  it("starts at 4 am with the clips saved until then", async () => {
    expect(await ask(at(29, 4, 1))).toEqual(at(29, 4));
    // Long after, a clip logged since 4 am still is not due.
    expect(await ask(at(29, 15))).toEqual(at(29, 4));
  });

  it("waits when memory is short or the computer is busy", async () => {
    expect(await ask(at(29, 4, 30), 24)).toBeUndefined();
    expect(await ask(at(29, 4, 30), 60, 0.8)).toBeUndefined();
    expect(await ask(at(29, 4, 30), 25, 0.75)).toEqual(at(29, 4));
  });

  it("catches up by day only on an idle computer with memory to spare", async () => {
    expect(await ask(at(29, 9), 39)).toBeUndefined();
    expect(await ask(at(29, 9), 60, 0.3)).toBeUndefined();
    expect(await ask(at(29, 9), 40, 0.25)).toEqual(at(29, 4));
  });
});

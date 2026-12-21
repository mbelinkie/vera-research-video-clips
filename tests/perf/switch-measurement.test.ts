import { expect, test } from "vitest";
import {
  percentiles,
  summarizeSwitches,
  summarizeRefusals,
  type SwitchSample,
} from "./switch-measurement.ts";

test("nearest rank p95 retains tails and delay cases remain separate", () => {
  expect(percentiles([99, 1, 3, 2, 4])).toEqual({ p50: 3, p95: 99 });
  const sample: SwitchSample = {
    scenario: "warm",
    delayMs: 0,
    firstPageMs: 10,
    usableMs: 20,
    requests: [
      {
        path: "/sources",
        method: "GET",
        status: 200,
        bytes: 42,
        startedMs: 0,
        settledMs: 10,
        outcome: "fulfilled",
      },
      {
        path: "/items",
        method: "GET",
        status: 200,
        bytes: 99,
        startedMs: 0,
        settledMs: 20,
        outcome: "canceled",
      },
    ],
  };
  const summary = summarizeSwitches([
    sample,
    { ...sample, delayMs: 150, firstPageMs: 160, usableMs: 170 },
  ]);
  expect(summary["warm/delay=0"]).toMatchObject({
    fulfilledBytes: { p50: 42, p95: 42 },
    requests: { p50: 2, p95: 2 },
    canceled: { p50: 1, p95: 1 },
  });
  expect(summary["warm/delay=150"]?.firstPageMs.p95).toBe(160);
  expect(() => percentiles([])).toThrow();
  expect(() => summarizeSwitches([{ ...sample, usableMs: 1 }])).toThrow();
});

test("refusal latency is summarized separately without a project first-page claim", () => {
  expect(
    summarizeRefusals([
      { delayMs: 0, refusedMs: 12, requests: [] },
      { delayMs: 150, refusedMs: 17, requests: [] },
    ]),
  ).toEqual({
    "delay=0": {
      samples: 1,
      refusedMs: { p50: 12, p95: 12 },
      requests: { p50: 0, p95: 0 },
      fulfilledBytes: { p50: 0, p95: 0 },
    },
    "delay=150": {
      samples: 1,
      refusedMs: { p50: 17, p95: 17 },
      requests: { p50: 0, p95: 0 },
      fulfilledBytes: { p50: 0, p95: 0 },
    },
  });
});

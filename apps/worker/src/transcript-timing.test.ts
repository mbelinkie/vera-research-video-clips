import { describe, expect, it } from "vitest";
import {
  summarizeTranscriptTimings,
  timeTranscriptStage,
  type TranscriptTimingSample,
} from "./transcript-timing.ts";

describe("transcript stage observations", () => {
  it("preserves provider results/errors and reports only numeric durations and allowlisted labels", async () => {
    const samples: TranscriptTimingSample[] = [];
    let now = 10;
    const clock = () => now;
    const sink = (sample: TranscriptTimingSample) => samples.push(sample);
    const value = { private: "transcript contents" };
    expect(
      await timeTranscriptStage(
        sink,
        "caption-acquisition",
        () => {
          now += 8;
          return value;
        },
        clock,
      ),
    ).toBe(value);
    const error = new Error("secret signed URL");
    await expect(
      timeTranscriptStage(
        sink,
        "caption-acquisition",
        async () => {
          now += 3;
          throw error;
        },
        clock,
      ),
    ).rejects.toBe(error);
    expect(samples).toEqual([
      { stage: "caption-acquisition", durationMs: 8, outcome: "ok" },
      { stage: "caption-acquisition", durationMs: 3, outcome: "error" },
    ]);
    expect(summarizeTranscriptTimings(samples)).toEqual({
      "caption-acquisition": { count: 2, failures: 1, p50Ms: 3, p95Ms: 8 },
    });
    expect(summarizeTranscriptTimings([])).toEqual({});
  });

  it("does not turn observer failure into processing failure", async () => {
    const sink = () => {
      throw new Error("diagnostic output unavailable");
    };
    expect(await timeTranscriptStage(sink, "finalize", async () => 42)).toBe(
      42,
    );
    const original = new Error("publication refused");
    await expect(
      timeTranscriptStage(sink, "finalize", () => {
        throw original;
      }),
    ).rejects.toBe(original);
  });
});

import { describe, expect, it } from "vitest";

import { approximateTimes } from "./approximate-times.tsx";

const picked = {
  selectionType: "transcript_range" as const,
  trackId: "00000000-0000-4000-8000-000000000001",
  transcriptVersion: 1,
  firstSegmentId: "00000000-0000-4000-8000-000000000002",
  lastSegmentId: "00000000-0000-4000-8000-000000000002",
  firstTokenId: "00000000-0000-4000-8000-000000000003",
  lastTokenId: "00000000-0000-4000-8000-000000000004",
  transcriptStartMs: 1_000,
  transcriptEndMs: 5_000,
  exportStartMs: 1_000,
  exportEndMs: 5_000,
  text: "canopy cover",
  timingPrecision: "cue" as const,
};
const { firstTokenId: _first, lastTokenId: _last, ...line } = picked;

describe("approximate clip times", () => {
  it("says a clip will tighten only while its words are being timed", () => {
    expect(approximateTimes(picked, "pending")).toBe(
      "Approximate times. This clip will tighten when word timing is done.",
    );
    // A whole caption, or one already sent for export, stays as it is.
    expect(approximateTimes(line, "pending")).toMatch(/by ear/);
    expect(approximateTimes(picked, "pending", false)).toMatch(/by ear/);
  });

  it("says to set In and Out by ear when word times are not coming", () => {
    expect(approximateTimes(picked, "unavailable")).toBe(
      "Approximate times: word timing didn't finish. Set In and Out by ear.",
    );
    for (const state of ["none", "ready", undefined] as const)
      expect(approximateTimes(picked, state)).toBe(
        "Approximate times. Set In and Out by ear.",
      );
  });

  it("says nothing about exact times or a range someone set", () => {
    for (const selection of [
      undefined,
      { ...picked, timingPrecision: "word" as const },
      { ...picked, exportEndMs: 4_200 },
      {
        selectionType: "player_time_range" as const,
        sourceStartMs: 1_000,
        sourceEndMs: 5_000,
        exportStartMs: 1_000,
        exportEndMs: 5_000,
        origin: "manual_player" as const,
        speechStatus: "speech" as const,
      },
    ])
      expect(approximateTimes(selection, "unavailable")).toBeUndefined();
  });
});

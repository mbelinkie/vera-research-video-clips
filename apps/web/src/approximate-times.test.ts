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
const track = {
  language: "en",
  text: "canopy cover",
  trackId: picked.trackId,
  trackVersion: 1,
  timingPrecision: "cue" as const,
};
const logged = {
  createdAt: "2026-12-28T15:00:00.000Z",
  exportStatus: "not_requested" as const,
  rangeRevision: 1,
  languageEvidence: {
    schemaVersion: 2 as const,
    native: { ...track, role: "native" as const },
    english: { ...track, role: "english" as const },
  },
};
const that = (day: number) => Date.parse(`2026-12-${day}T16:00:00.000Z`);

describe("approximate clip times", () => {
  it("says a clip tightens overnight", () => {
    expect(approximateTimes(picked, logged, that(28))).toBe(
      "Approximate times. This clip tightens overnight, when the Mac isn’t busy.",
    );
    expect(approximateTimes(picked)).toBe(
      "Approximate times. Clips from English videos tighten overnight.",
    );
  });

  it("says to set In and Out by ear when it will not tighten", () => {
    for (const clip of [
      // Timed already, and an end word was not found.
      { ...logged, rangeRevision: 2 },
      { ...logged, exportStatus: "queued" as const },
      {
        ...logged,
        languageEvidence: {
          ...logged.languageEvidence,
          native: {
            ...logged.languageEvidence.native,
            trackId: "00000000-0000-4000-8000-000000000009",
          },
        },
      },
    ])
      expect(approximateTimes(picked, clip, that(28))).toBe(
        "Approximate times. Set In and Out by ear.",
      );
    expect(approximateTimes(picked, logged, that(31))).toMatch(/by ear/);
  });

  it("follows what the night's work found", () => {
    const at = (wordTiming: "waiting" | "running" | "settled", day: number) =>
      approximateTimes(picked, { ...logged, wordTiming }, that(day));
    // A failed try is taken again, even past the usual two nights.
    expect(at("waiting", 31)).toMatch(/tightens overnight/);
    expect(at("running", 28)).toBe(
      "Approximate times. This clip is tightening now.",
    );
    // Looked at on its first night, and its words were not found.
    expect(at("settled", 28)).toMatch(/by ear/);
  });

  it("says nothing about exact times or a range someone set", () => {
    for (const selection of [
      undefined,
      { ...picked, timingPrecision: "word" as const },
      { ...picked, exportEndMs: 5_200 },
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
      expect(approximateTimes(selection, logged, that(28))).toBeUndefined();
  });
});

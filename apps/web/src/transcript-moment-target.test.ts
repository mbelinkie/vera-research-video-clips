import { describe, expect, it } from "vitest";
import type { NormalizedTranscript } from "@research-video/contracts";
import {
  transcriptText,
  type TranscriptText,
} from "./lifted/video-transcript-values.ts";
import { momentTranscriptRange } from "./transcript-moment-target.ts";

const text: TranscriptText = {
  W: [
    { t: "one", n: "one", s: 2, e: 3, measured: true },
    { t: "two", n: "two", s: 3, e: 4, measured: true },
    { t: "No speech", n: "", s: 4, e: 10, gap: true },
    { t: "next", n: "next", s: 10, e: 12 },
    { t: "line", n: "line", s: 10, e: 12 },
  ],
  VSENT: [
    { first: 0, last: 1, s: 2, e: 4, pause: 6, txt: "one two" },
    { first: 2, last: 2, s: 4, e: 10, pause: 0, gap: true, txt: "[no speech]" },
    { first: 3, last: 4, s: 10, e: 12, pause: 0, txt: "next line" },
  ],
  WC: [0, 4, 8, 18, 23],
  wordTimed: false,
};

const fixture = (
  lines: [number, number, string][],
  timingPrecision: NormalizedTranscript["track"]["timingPrecision"] = "cue",
): NormalizedTranscript => ({
  track: {
    timingPrecision,
    source: timingPrecision === "estimated" ? "youtube-auto" : "youtube-manual",
  } as NormalizedTranscript["track"],
  segments: lines.map(([startMs, endMs, text], ordinal) => ({
    id: `s${ordinal}`,
    trackId: "t",
    ordinal,
    startMs,
    endMs,
    text,
  })),
  tokens: [],
});

describe("saved moment transcript range", () => {
  it.each([
    [-100, [0, 1]],
    [0, [0, 1]],
    [2_000, [0, 0]],
    [2_999, [0, 0]],
    [3_000, [1, 1]],
    [3_999, [1, 1]],
    [4_000, [0, 1]],
    [5_000, [0, 1]],
    [7_000, [0, 1]],
    [7_001, [3, 4]],
    [10_000, [3, 4]],
    [11_500, [3, 4]],
    [12_000, [3, 4]],
    [15_000, [3, 4]],
  ] as const)("resolves moment %i ms to %j", (ms, range) => {
    expect(momentTranscriptRange(text, ms)).toEqual(range);
  });

  it("has no target for invalid timestamps, empty text or silence alone", () => {
    for (const ms of [NaN, Infinity, -Infinity])
      expect(momentTranscriptRange(text, ms)).toBeUndefined();
    expect(
      momentTranscriptRange(transcriptText(fixture([])), 20),
    ).toBeUndefined();
    const silence: TranscriptText = {
      W: [text.W[2]!],
      VSENT: [{ ...text.VSENT[1]!, first: 0, last: 0 }],
      WC: [0],
      wordTimed: false,
    };
    expect(momentTranscriptRange(silence, 7_000)).toBeUndefined();
  });

  it("uses actual lifted cues and skips generated silence, even in a long gap", () => {
    const lifted = transcriptText(
      fixture([
        [2_000, 4_000, "one two"],
        [10_000, 12_000, "next line"],
      ]),
    );
    expect(lifted.W[2]?.gap).toBe(true);
    expect(momentTranscriptRange(lifted, 3_000)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 6_999)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 7_000)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 7_001)).toEqual([3, 4]);
  });

  it("keeps millisecond midpoint ties earlier, even for fractional seconds", () => {
    const lifted = transcriptText(
      fixture([
        [0, 100, "first"],
        [300, 400, "second"],
      ]),
    );
    expect(momentTranscriptRange(lifted, 199)).toEqual([0, 0]);
    expect(momentTranscriptRange(lifted, 200)).toEqual([0, 0]);
    expect(momentTranscriptRange(lifted, 201)).toEqual([1, 1]);
  });

  it("uses the later containing cue on overlap or a shared edge", () => {
    const lifted = transcriptText(
      fixture([
        [1_000, 5_000, "long first"],
        [3_000, 4_000, "short second"],
        [5_000, 6_000, "third"],
      ]),
    );
    expect(momentTranscriptRange(lifted, 3_000)).toEqual([2, 3]);
    expect(momentTranscriptRange(lifted, 4_000)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 5_000)).toEqual([4, 4]);
  });

  it("keeps the first displayed measured word on overlap, without playback tolerance", () => {
    const lifted = transcriptText(
      fixture([[1_000, 4_000, "first second"]], "word"),
    );
    const raw = fixture([[1_000, 4_000, "first second"]], "word");
    raw.tokens = [
      {
        id: "a",
        segmentId: "s0",
        ordinal: 0,
        text: "first",
        startMs: 1_200,
        endMs: 2_000,
      },
      {
        id: "b",
        segmentId: "s0",
        ordinal: 1,
        text: "second",
        startMs: 1_900,
        endMs: 2_500,
      },
    ];
    const timed = transcriptText(raw);
    expect(timed.W.every((word) => word.measured)).toBe(true);
    expect(momentTranscriptRange(timed, 1_199)).toEqual([0, 1]);
    expect(momentTranscriptRange(timed, 1_950)).toEqual([0, 0]);
    expect(momentTranscriptRange(timed, 2_000)).toEqual([1, 1]);
    expect(momentTranscriptRange(timed, 2_500)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 1_950)).toEqual([0, 1]);
  });

  it("flashes all displayed pieces of one measured token, not its neighbors", () => {
    const raw = fixture([[1_000, 4_000, "New York city"]], "word");
    raw.tokens = [
      {
        id: "a",
        segmentId: "s0",
        ordinal: 0,
        text: "New York",
        startMs: 1_200,
        endMs: 2_000,
      },
      {
        id: "b",
        segmentId: "s0",
        ordinal: 1,
        text: "city",
        startMs: 2_000,
        endMs: 3_000,
      },
    ];
    const lifted = transcriptText(raw);
    expect(lifted.W.map((word) => word.t)).toEqual(["New", "York", "city"]);
    expect(momentTranscriptRange(lifted, 1_500)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 2_000)).toEqual([2, 2]);
  });

  it("uses a whole line for estimated starts, but exact acoustic words in a mixed line", () => {
    const raw = fixture([[1_000, 4_000, "first second"]], "estimated");
    raw.tokens = [
      {
        id: "a",
        segmentId: "s0",
        ordinal: 0,
        text: "first",
        startMs: 1_200,
        endMs: 2_000,
        endTiming: "derived",
      },
      {
        id: "b",
        segmentId: "s0",
        ordinal: 1,
        text: "second",
        startMs: 2_100,
        endMs: 3_000,
        alignmentStatus: "acoustic",
      },
    ];
    const lifted = transcriptText(raw);
    expect(lifted.W[0]).toMatchObject({ s: 1.2, e: 2 });
    expect(lifted.W[0]?.measured).toBeUndefined();
    expect(lifted.W[1]?.measured).toBe(true);
    expect(momentTranscriptRange(lifted, 1_500)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 2_050)).toEqual([0, 1]);
    expect(momentTranscriptRange(lifted, 2_500)).toEqual([1, 1]);
  });
});

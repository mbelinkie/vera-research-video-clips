import { describe, expect, it } from "vitest";
import type { NormalizedTranscript } from "@research-video/contracts";

import { transcriptText } from "./lifted/video-transcript-values.ts";
import { playingLine } from "./transcript-playback-line.ts";

/** "I have nothing." 1–3 s, "Zip -- zilch zippo." 3–6 s, "Later." 8–9 s. */
function transcript(
  measured: Record<string, [number, number]> = {},
): NormalizedTranscript {
  const lines: [number, number, string][] = [
    [1_000, 3_000, "I have nothing."],
    [3_000, 6_000, "Zip -- zilch zippo."],
    [8_000, 9_000, "Later."],
  ];
  return {
    track: { timingPrecision: "cue", source: "youtube-manual" },
    segments: lines.map(([startMs, endMs, text], i) => ({
      id: `s${i}`,
      ordinal: i,
      startMs,
      endMs,
      text,
    })),
    tokens: lines.flatMap(([, , line], i) =>
      line.split(" ").map((text, k) => ({
        id: `t${i}-${k}`,
        segmentId: `s${i}`,
        ordinal: k,
        text,
        ...(measured[text]
          ? {
              startMs: measured[text][0],
              endMs: measured[text][1],
              alignmentStatus: "acoustic",
            }
          : { alignmentStatus: "unaligned" }),
      })),
    ),
  } as unknown as NormalizedTranscript;
}

const said = (raw: NormalizedTranscript, seconds: number) => {
  const text = transcriptText(raw);
  const line = playingLine(text, seconds);
  return (
    line &&
    text.W.slice(line[0], line[1] + 1)
      .map((word) => word.t)
      .join(" ")
  );
};

describe("the caption being spoken", () => {
  it("is the one caption whose time covers the playhead", () => {
    expect(said(transcript(), 1)).toBe("I have nothing.");
    expect(said(transcript(), 2.9)).toBe("I have nothing.");
    expect(said(transcript(), 3)).toBe("Zip -- zilch zippo.");
  });

  it("is nothing before, between and after captions", () => {
    expect(said(transcript(), 0.5)).toBeUndefined();
    expect(said(transcript(), 7)).toBeUndefined();
    expect(said(transcript(), 9)).toBeUndefined();
  });

  it("gives way to measured words, in speech and in their pauses", () => {
    const raw = transcript({
      I: [1_000, 1_200],
      have: [1_300, 1_500],
      "nothing.": [2_200, 2_600],
    });
    expect(said(raw, 1.4)).toBeUndefined();
    expect(said(raw, 1.9)).toBeUndefined();
    expect(said(raw, 2.9)).toBeUndefined();
  });

  it("returns where the aligner missed a real word, but not a dash", () => {
    const raw = transcript({ Zip: [3_000, 3_300], "zippo.": [5_000, 5_500] });
    // "-- zilch" lies between the two measured words.
    expect(said(raw, 4)).toBe("Zip -- zilch zippo.");
    expect(said(raw, 5.8)).toBeUndefined();
    const dash = transcript({
      Zip: [3_000, 3_300],
      zilch: [4_500, 4_800],
      "zippo.": [5_000, 5_500],
    });
    expect(said(dash, 4)).toBeUndefined();
    dash.segments[1]!.text = dash.segments[1]!.text.replace("--", "(Laughter)");
    dash.tokens.find((token) => token.text === "--")!.text = "(Laughter)";
    expect(said(dash, 4)).toBeUndefined();
  });

  it("covers a missed first or last word up to the caption's own edges", () => {
    const raw = transcript({ zilch: [4_000, 4_400] });
    expect(said(raw, 3.2)).toBe("Zip -- zilch zippo.");
    expect(said(raw, 5.9)).toBe("Zip -- zilch zippo.");
  });

  it("uses the later of two overlapping captions", () => {
    const raw = transcript();
    raw.segments[0]!.endMs = 4_000;
    expect(said(raw, 3.5)).toBe("Zip -- zilch zippo.");
  });
});

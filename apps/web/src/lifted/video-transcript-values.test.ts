import { describe, expect, it, vi } from "vitest";

import type { NormalizedTranscript } from "@research-video/contracts";

import {
  caretAfter,
  shiftSelection,
  selectionFromCaptureWords,
  captureHighlight,
  initialTranscript,
  norm,
  searchMatches,
  seekTarget,
  transcriptText,
  videoTranscriptValues,
  wordAt,
  wordAtTime,
  wordsIn,
} from "./video-transcript-values.ts";

const track = (timingPrecision: "word" | "cue") =>
  ({
    id: "t",
    videoId: "Rf7pT2vNc8E",
    language: "en",
    kind: "english",
    source: "captions",
    provider: "fixture",
    timingPrecision,
    schemaVersion: 1,
    contentSha256: "0".repeat(64),
    version: 1,
  }) as unknown as NormalizedTranscript["track"];

const segment = (
  id: string,
  ordinal: number,
  startMs: number,
  endMs: number,
  text: string,
) => ({
  id,
  trackId: "t",
  ordinal,
  startMs,
  endMs,
  text,
});

/** Two caption lines 20 s apart, word-timed like the design's fixture. */
function wordTimed(): NormalizedTranscript {
  const lines = [
    segment("s1", 0, 14_000, 15_200, "We measured canopy cover"),
    segment("s2", 1, 36_000, 37_000, "Heat island data"),
  ];
  let ordinal = 0;
  const tokens = lines.flatMap((line) =>
    line.text.split(" ").map((text, k) => ({
      id: `${line.id}-${k}`,
      segmentId: line.id,
      ordinal: ordinal++,
      text,
      startMs: line.startMs + k * 300,
      endMs: line.startMs + k * 300 + 250,
    })),
  );
  return { track: track("word"), segments: lines, tokens };
}

function cueTimed(): NormalizedTranscript {
  return {
    track: track("cue"),
    segments: [
      segment("s1", 0, 2_000, 6_000, "The canopy gap shows up"),
      segment("s2", 1, 6_500, 9_000, "in those calls."),
    ],
    tokens: [],
  };
}

function values(
  overrides: {
    ph?: number;
    playing?: boolean;
    q?: string;
    userId?: string;
    marks?: import("./capture-frame-values.ts").CaptureMarks;
  } = {},
) {
  const jump = vi.fn();
  const props = videoTranscriptValues(
    {
      text: transcriptText(wordTimed()),
      keywords: ["Heat island", "Canopy", "Council"],
      clips: [
        {
          id: "c",
          startMs: 14_000,
          endMs: 14_550,
          notes: "",
          createdBy: "me",
          createdAt: "2026-11-19T12:00:00.000Z",
        },
      ],
      userId: overrides.userId,
      ph: overrides.ph ?? 0,
      playing: overrides.playing ?? false,
      marks: overrides.marks,
    },
    { ...initialTranscript, q: overrides.q ?? "" },
    {
      jump,
      setQ: () => undefined,
      searchKey: () => undefined,
      textDown: () => undefined,
      textKey: () => undefined,
      textFocus: () => undefined,
      textBlur: () => undefined,
      textRef: null,
      scRef: null,
    },
  );
  return { props, jump };
}
const runsText = (props: ReturnType<typeof values>["props"]) =>
  props.chunks.map((c) => c.runs.map((r) => r.t).join(""));

describe("transcript words", () => {
  it("keeps word timing from a word-timed transcript and marks silence", () => {
    const text = transcriptText(wordTimed());
    expect(text.wordTimed).toBe(true);
    expect(text.W.map((w) => w.t)).toEqual([
      "We",
      "measured",
      "canopy",
      "cover",
      "No speech · 21 s",
      "Heat",
      "island",
      "data",
    ]);
    expect(text.W[1]).toMatchObject({ n: "measured", s: 14.3, e: 14.55 });
    expect(text.W[4]).toMatchObject({ gap: true, s: 15.2, e: 36 });
    // Character offsets, as the design's `offs`: each word plus a space.
    expect(text.WC.slice(0, 3)).toEqual([0, 3, 12]);
  });

  it("gives every word its caption's time when the transcript is cue-timed", () => {
    const text = transcriptText(cueTimed());
    expect(text.wordTimed).toBe(false);
    expect(text.W.every((w, i) => w.s === (i < 5 ? 2 : 6.5))).toBe(true);
    // A 0.5 s pause is not a "No speech" stretch.
    expect(text.W.some((w) => w.gap)).toBe(false);
  });

  it("normalizes words as the design does", () => {
    expect(norm("Summer.")).toBe("summer");
    expect(norm("‘block-by-block’")).toBe("block-by-block");
    expect(norm("isn’t")).toBe("isn't");
  });
});

describe("active word and seek target", () => {
  it("finds the playing word only in a word-timed transcript", () => {
    const text = transcriptText(wordTimed());
    expect(wordAtTime(text, 14.35)).toBe(1);
    expect(wordAtTime(text, 14.58)).toBe(1); // the design's 50 ms tail
    expect(wordAtTime(text, 3)).toBe(-1);
    expect(wordAtTime(transcriptText(cueTimed()), 3)).toBe(-1);
  });

  it("seeks to a word's own start, or to its caption's start", () => {
    expect(seekTarget(transcriptText(wordTimed()), 2)).toBe(14_600);
    expect(seekTarget(transcriptText(wordTimed()), 4)).toBe(15_200);
    expect(seekTarget(transcriptText(cueTimed()), 3)).toBe(2_000);
    expect(seekTarget(transcriptText(cueTimed()), 99)).toBeUndefined();
  });

  it("maps a character offset to its word, and arrows move the caret", () => {
    const text = transcriptText(wordTimed());
    expect(wordAt(text.WC, text.W, 0)).toEqual({ i: 0, inSp: false });
    expect(wordAt(text.WC, text.W, 2)).toEqual({ i: 0, inSp: true });
    expect(wordAt(text.WC, text.W, 5)).toEqual({ i: 1, inSp: false });
    expect(caretAfter("ArrowRight", 0, 8)).toBe(1);
    expect(caretAfter("ArrowLeft", 0, 8)).toBe(0);
    expect(caretAfter("ArrowRight", 7, 8)).toBe(7);
    expect(caretAfter("Enter", 3, 8)).toBeUndefined();
  });

  it("selects the caret's word on the first Shift+arrow, then extends", () => {
    // The design's textKey: without an anchor the caret stays and is selected.
    expect(shiftSelection("ArrowRight", 0, undefined, 8)).toEqual({
      anchor: 0,
      caret: 0,
    });
    expect(shiftSelection("ArrowRight", 0, 0, 8)).toEqual({
      anchor: 0,
      caret: 1,
    });
    expect(shiftSelection("ArrowLeft", 3, 5, 8)).toEqual({
      anchor: 5,
      caret: 2,
    });
    expect(shiftSelection("Enter", 3, undefined, 8)).toBeUndefined();
  });

  it("lists the words a clip covers", () => {
    const text = transcriptText(wordTimed());
    expect(wordsIn(text.W, 14, 14.55)).toEqual([0, 1]);
    expect(wordsIn(text.W, 20, 30)).toEqual([4]);
  });
});

describe("lifted values", () => {
  it("chunks the text at silence with the design's times", () => {
    const { props } = values();
    expect(props.chunks.map((c) => c.time)).toEqual(["0:14", "0:15", "0:36"]);
    expect(runsText(props)).toEqual([
      "We measured canopy cover",
      "No speech · 21 s",
      "Heat island data",
    ]);
    expect(props.isVideo).toBe(true);
    expect(props.isArticle).toBe(false);
  });

  it("shows keyword chips with counts and names the ones with no hits", () => {
    const { props, jump } = values();
    expect(props.kwChips.map((k) => [k.label, k.count])).toEqual([
      ["Heat island", "1"],
      ["Canopy", "1"],
    ]);
    expect(props.kwChips[0]!.aria).toBe("Heat island, 1 mention. Jump to next");
    expect(props.kwRest).toBe("+1 no hits");
    expect(props.kwRestNames).toBe("No hits here: Council");
    props.kwChips[1]!.jump!({} as never);
    expect(jump).toHaveBeenCalledWith(
      [2, 2],
      { kwOn: "Canopy", kwAt: { Canopy: 0 } },
      "Canopy, 1 of 1",
    );
    // Keywords are bold in the text.
    const canopy = props.chunks[0]!.runs.find((r) => r.t === "canopy");
    expect(canopy?.st).toContain("font-weight:700");
  });

  it("underlines logged words: solid for mine, dotted for others", () => {
    const others = values().props.chunks[0]!.runs[0]!;
    expect(others.t).toBe("We measured");
    expect(others.st).toContain("border-bottom:2px dotted #8b929e");
    const mine = values({ userId: "me" }).props.chunks[0]!.runs[0]!;
    expect(mine.st).toContain("border-bottom:2px solid #c49b50");
  });

  it("marks the playing word only while it plays", () => {
    const playing = values({ ph: 14.65, playing: true }).props.chunks[0]!.runs;
    expect(playing.find((r) => r.t === "canopy")?.st).toContain(
      "background:#dfe3e8",
    );
    const paused = values({ ph: 14.65 }).props.chunks[0]!.runs;
    expect(paused.some((r) => r.st.includes("#dfe3e8"))).toBe(false);
  });

  it("searches whole words with a prefix last word", () => {
    const text = transcriptText(wordTimed());
    expect(searchMatches(text.W, "heat isl")).toEqual([[5, 6]]);
    expect(searchMatches(text.W, "  ")).toEqual([]);
    const { props, jump } = values({ q: "can" });
    expect(props.matchLabel).toBe("1 of 1");
    expect(props.noMatches).toBe(false);
    props.nextMatch!({} as never);
    expect(jump).toHaveBeenCalledWith([2, 2], { mi: 0 }, "Match 1 of 1");
    expect(values({ q: "zebra" }).props.matchLabel).toBe("None");
    expect(values({ q: "zebra" }).props.noMatches).toBe(true);
  });
});

function canonicalFixture(
  original: NormalizedTranscript,
): NormalizedTranscript {
  const id = (n: number) =>
    `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const trackId = id(1);
  const segments = original.segments.map((seg, i) => ({
    ...seg,
    id: id(i + 2),
    trackId,
  }));
  return {
    ...original,
    track: { ...original.track, id: trackId, source: "fixture" },
    segments,
    tokens: original.tokens.map((token, i) => ({
      ...token,
      id: id(i + 100),
      segmentId:
        segments[
          original.segments.findIndex((seg) => seg.id === token.segmentId)
        ]!.id,
    })),
  };
}

describe("capture selection", () => {
  it("uses exact token IDs in either direction, not display word text or gap timing", () => {
    const raw = canonicalFixture(wordTimed());
    raw.tokens[1]!.text = "measured measured";
    const text = transcriptText(raw);
    const forward = selectionFromCaptureWords(raw, text, 1, 3, 40000);
    expect(forward).toMatchObject({
      firstTokenId: raw.tokens[1]!.id,
      lastTokenId: raw.tokens[2]!.id,
      transcriptStartMs: 14300,
      transcriptEndMs: 14850,
      timingPrecision: "word",
      text: "measured measured canopy",
    });
    expect(selectionFromCaptureWords(raw, text, 3, 1, 40000)).toEqual(forward);
    expect(text.W[1]!.boundary).toEqual(text.W[2]!.boundary);
    expect(selectionFromCaptureWords(raw, text, 5, 3, 40000)).toBeUndefined();
    expect(selectionFromCaptureWords(raw, text, 1, 3, 14400)).toBeUndefined();
  });
  it("uses cue IDs and refuses to invent word timing in mixed data", () => {
    const raw = canonicalFixture(cueTimed());
    const selected = selectionFromCaptureWords(raw, transcriptText(raw), 2, 1);
    expect(selected).toMatchObject({
      firstSegmentId: raw.segments[0]!.id,
      lastSegmentId: raw.segments[0]!.id,
      transcriptStartMs: 2000,
      transcriptEndMs: 6000,
      timingPrecision: "cue",
    });
    expect(selected?.firstTokenId).toBeUndefined();
    const mixed = canonicalFixture(wordTimed());
    delete mixed.tokens[5]!.startMs;
    delete mixed.tokens[5]!.endMs;
    const text = transcriptText(mixed);
    expect(text.wordTimed).toBe(false);
    expect(selectionFromCaptureWords(mixed, text, 1, 6)).toMatchObject({
      timingPrecision: "cue",
      transcriptStartMs: 14000,
      transcriptEndMs: 37000,
    });
  });
  it("shows only a complete selection highlight and retains the default", () => {
    const text = transcriptText(wordTimed());
    expect(captureHighlight(text.W, { inMs: 14000 })).toBeNull();
    expect(captureHighlight(text.W, { inMs: 15000, outMs: 14000 })).toBeNull();
    expect(captureHighlight(text.W, { inMs: 20000, outMs: 30000 })).toBeNull();
    expect(captureHighlight(text.W, { inMs: 14300, outMs: 14850 })).toEqual([
      1, 2,
    ]);
    expect(
      values()
        .props.chunks.flatMap((c) => c.runs)
        .some((r) => r.st.includes("#b9d3f5")),
    ).toBe(false);
    expect(
      values({ marks: { inMs: 14300, outMs: 14850 } })
        .props.chunks.flatMap((c) => c.runs)
        .some((r) => r.st.includes("#b9d3f5")),
    ).toBe(true);
  });
});

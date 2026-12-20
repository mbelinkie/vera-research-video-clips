import { describe, expect, it, vi } from "vitest";

import type { NormalizedTranscript } from "@research-video/contracts";

import {
  caretAfter,
  shiftSelection,
  selectionFromCaptureWords,
  captureHighlight,
  initialTranscript,
  norm,
  occ,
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
    mi?: number;
    text?: ReturnType<typeof transcriptText>;
    userId?: string;
    marks?: import("./capture-frame-values.ts").CaptureMarks;
  } = {},
) {
  const jump = vi.fn();
  const jumpMatch = vi.fn();
  const searchKey = vi.fn();
  const props = videoTranscriptValues(
    {
      text: overrides.text ?? transcriptText(wordTimed()),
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
    { ...initialTranscript, q: overrides.q ?? "", mi: overrides.mi ?? 0 },
    {
      jump,
      jumpMatch,
      setQ: () => undefined,
      searchKey,
      textDown: () => undefined,
      textKey: () => undefined,
      textFocus: () => undefined,
      textBlur: () => undefined,
      textRef: null,
      scRef: null,
    },
  );
  return { props, jump, jumpMatch, searchKey };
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

  it("keeps persisted auto-caption word starts without claiming exact ends", () => {
    const raw = canonicalFixture(wordTimed());
    raw.track.timingPrecision = "estimated";
    raw.track.source = "youtube-auto";
    raw.tokens = raw.tokens.map((token) => ({
      ...token,
      endTiming: "derived",
    }));
    const text = transcriptText(raw);
    expect(text.wordTimed).toBe(false);
    expect(seekTarget(text, 2)).toBe(14_600);
    expect(selectionFromCaptureWords(raw, text, 2, 3)).toMatchObject({
      firstTokenId: raw.tokens[2]!.id,
      lastTokenId: raw.tokens[3]!.id,
      transcriptStartMs: 14600,
      transcriptEndMs: 15150,
      timingPrecision: "estimated",
      endTiming: "derived",
    });
    const unproven = {
      ...raw,
      tokens: raw.tokens.map(({ endTiming: _endTiming, ...token }) => token),
    };
    expect(seekTarget(transcriptText(unproven), 2)).toBe(14_000);
    const otherProvider = {
      ...raw,
      track: { ...raw.track, source: "generated" as const },
    };
    expect(seekTarget(transcriptText(otherProvider), 2)).toBe(14_000);
    // An incomplete cue must not invent exact starts or token boundaries.
    const missingToken = {
      ...raw,
      tokens: raw.tokens.filter((_, i) => i !== 2),
    };
    const missing = transcriptText(missingToken);
    expect(missing.W[2]!.t).toBe("canopy");
    expect(seekTarget(missing, 2)).toBe(14_000);
    expect(missing.W[2]!.boundary?.tokenId).toBeUndefined();
    delete raw.tokens[2]!.startMs;
    delete raw.tokens[2]!.endMs;
    const incomplete = transcriptText(raw);
    expect(seekTarget(incomplete, 2)).toBe(14_000);
    expect(incomplete.W[2]!.boundary?.tokenId).toBeUndefined();
  });

  it("projects interleaved tokens and out-of-order segments without mutating the publication", () => {
    const early = segment("early", 0, 1000, 2000, "One two three");
    const late = segment("late", 2, 8000, 9000, "Later cue");
    const sameStart = segment("same", 1, 1000, 2000, "Again");
    const raw: NormalizedTranscript = {
      track: track("word"),
      segments: [late, sameStart, early],
      tokens: [
        {
          id: "last",
          segmentId: "early",
          ordinal: 2,
          text: "three",
          startMs: 1600,
          endMs: 1900,
        },
        {
          id: "again",
          segmentId: "same",
          ordinal: 3,
          text: "Again",
          startMs: 1000,
          endMs: 2000,
        },
        {
          id: "first",
          segmentId: "early",
          ordinal: 0,
          text: "One two",
          startMs: 1000,
          endMs: 1500,
        },
        {
          id: "cue",
          segmentId: "late",
          ordinal: 4,
          text: "Later",
          startMs: 8000,
          endMs: 8500,
        },
        { id: "unaligned", segmentId: "late", ordinal: 5, text: "cue" },
      ],
    };
    const before = structuredClone(raw);
    Object.freeze(raw.track);
    raw.segments.forEach(Object.freeze);
    raw.tokens.forEach(Object.freeze);
    Object.freeze(raw.segments);
    Object.freeze(raw.tokens);
    Object.freeze(raw);

    const expected = {
      W: [
        {
          t: "One",
          n: "one",
          s: 1,
          e: 1.5,
          boundary: { segmentId: "early", tokenId: "first" },
        },
        {
          t: "two",
          n: "two",
          s: 1,
          e: 1.5,
          boundary: { segmentId: "early", tokenId: "first" },
        },
        {
          t: "three",
          n: "three",
          s: 1.6,
          e: 1.9,
          boundary: { segmentId: "early", tokenId: "last" },
        },
        {
          t: "Again",
          n: "again",
          s: 1,
          e: 2,
          boundary: { segmentId: "same", tokenId: "again" },
        },
        { t: "No speech · 6 s", n: "", s: 2, e: 8, gap: true },
        { t: "Later", n: "later", s: 8, e: 9, boundary: { segmentId: "late" } },
        { t: "cue", n: "cue", s: 8, e: 9, boundary: { segmentId: "late" } },
      ],
      WC: [0, 4, 8, 14, 20, 36, 42],
      VSENT: [
        { first: 0, last: 2, s: 1, e: 2, pause: 0, txt: "One two three" },
        { first: 3, last: 3, s: 1, e: 2, pause: 6, txt: "Again" },
        {
          first: 4,
          last: 4,
          s: 2,
          e: 8,
          pause: 0,
          gap: true,
          txt: "[no speech]",
        },
        { first: 5, last: 6, s: 8, e: 9, pause: 0, txt: "Later cue" },
      ],
      wordTimed: false,
    };
    expect(transcriptText(raw)).toEqual(expected);
    expect(transcriptText(raw)).toEqual(expected);
    expect(raw).toEqual(before);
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
    const { props, jump, jumpMatch } = values({ q: "can" });
    expect(props.matchLabel).toBe("1 of 1");
    expect(props.noMatches).toBe(false);
    props.nextMatch!({} as never);
    expect(jumpMatch).toHaveBeenCalledWith([2, 2], { mi: 0 }, "Match 1 of 1");
    expect(jump).not.toHaveBeenCalled();
    expect(values({ q: "zebra" }).props.matchLabel).toBe("None");
    expect(values({ q: "zebra" }).props.noMatches).toBe(true);
  });
});

describe("Find occurrence navigation", () => {
  it("finds, highlights and cycles through both Cyrillic words at their own times", () => {
    const line = segment("s1", 0, 1000, 3000, "Привет мир привет");
    const cyrillic = transcriptText({
      track: track("word"),
      segments: [line],
      tokens: line.text.split(" ").map((text, i) => ({
        id: `token-${i}`,
        segmentId: line.id,
        ordinal: i,
        text,
        startMs: 1000 + i * 600,
        endMs: 1500 + i * 600,
      })),
    });
    expect(searchMatches(cyrillic.W, "Привет")).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(searchMatches(cyrillic.W, "ПРИВ")).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(searchMatches(cyrillic.W, "привет ми")).toEqual([[0, 1]]);
    expect(searchMatches(cyrillic.W, "ривет")).toEqual([]);
    expect(searchMatches(cyrillic.W, "!!!")).toEqual([]);
    // Shared keyword occurrence matching remains whole-word, not prefix.
    expect(occ(cyrillic.W, "ПРИВЕТ")).toEqual([
      [0, 0],
      [2, 2],
    ]);
    expect(occ(cyrillic.W, "прив")).toEqual([]);
    const first = values({ text: cyrillic, q: "Привет" });
    expect(first.props.matchLabel).toBe("1 of 2");
    const runs = first.props.chunks.flatMap((chunk) => chunk.runs);
    expect(runs.find((run) => run.t === "Привет")?.st).toContain(
      "background:#c9ced6",
    );
    expect(runs.find((run) => run.t === "привет")?.st).toContain(
      "background:#e6e8eb",
    );
    expect(runsText(first.props)).toEqual([line.text]);
    first.props.nextMatch!({} as never);
    expect(first.jumpMatch).toHaveBeenCalledWith(
      [2, 2],
      { mi: 1 },
      "Match 2 of 2",
    );
    expect(seekTarget(cyrillic, first.jumpMatch.mock.calls[0]![0][0])).toBe(
      2200,
    );
    const second = values({ text: cyrillic, q: "Привет", mi: 1 });
    expect(second.props.matchLabel).toBe("2 of 2");
    second.props.nextMatch!({} as never);
    second.props.prevMatch!({} as never);
    expect(second.jumpMatch.mock.calls).toEqual([
      [[0, 0], { mi: 0 }, "Match 1 of 2"],
      [[0, 0], { mi: 0 }, "Match 1 of 2"],
    ]);
    expect(seekTarget(cyrillic, second.jumpMatch.mock.calls[0]![0][0])).toBe(
      1000,
    );
    expect(first.jump).not.toHaveBeenCalled();
  });

  it("preserves accented letters, combining marks and non-ASCII decimal digits", () => {
    const raw = "CAFÉ cafe\u0301 cafe कि क १२ 12";
    const accented = transcriptText({
      track: track("cue"),
      segments: [segment("s1", 0, 5000, 7000, raw)],
      tokens: [],
    });
    expect(searchMatches(accented.W, "café")).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(searchMatches(accented.W, "cafe\u0301")).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(searchMatches(accented.W, "कि")).toEqual([[3, 3]]);
    expect(searchMatches(accented.W, "१२")).toEqual([[5, 5]]);
    expect(searchMatches(accented.W, "12")).toEqual([[6, 6]]);
    expect(accented.W[1]!.t).toBe("cafe\u0301");
    expect(seekTarget(accented, 1)).toBe(5000);
    expect(norm("‘block-by-block’!")).toBe("block-by-block");
  });

  const text = transcriptText({
    track: track("cue"),
    segments: [
      segment("s1", 0, 1000, 2000, "Heat HEAT island"),
      segment("s2", 1, 2100, 3000, "heat island heat."),
      segment("s3", 2, 10000, 11000, "island"),
    ],
    tokens: [],
  });
  it("counts repeated words and normalized cross-cue phrases, retaining the approved prefix rules", () => {
    expect(searchMatches(text.W, "heat")).toEqual([
      [0, 0],
      [1, 1],
      [3, 3],
      [5, 5],
    ]);
    expect(searchMatches(text.W, "ISLAND \n  HEAT")).toEqual([
      [2, 3],
      [4, 5],
    ]);
    expect(searchMatches(text.W, "heat isl")).toEqual([
      [1, 2],
      [3, 4],
    ]);
    expect(searchMatches(text.W, "land")).toEqual([]);
    expect(searchMatches(text.W, "no speech")).toEqual([]);
    expect(seekTarget(text, 2)).toBe(1000);
    expect(seekTarget(text, 3)).toBe(2100);
    expect(runsText(values({ text, q: "heat" }).props)).toEqual(
      runsText(values({ text }).props),
    );
  });

  function key(key: string, shiftKey = false, isComposing = false) {
    return {
      key,
      shiftKey,
      nativeEvent: { isComposing },
      preventDefault: vi.fn(),
    };
  }

  it("wraps in both directions and clamps stale indices without invoking keyword jumps", () => {
    const first = values({ text, q: "heat" });
    first.props.nextMatch!({} as never);
    expect(first.jumpMatch).toHaveBeenLastCalledWith(
      [1, 1],
      { mi: 1 },
      "Match 2 of 4",
    );
    first.props.prevMatch!({} as never);
    expect(first.jumpMatch).toHaveBeenLastCalledWith(
      [5, 5],
      { mi: 3 },
      "Match 4 of 4",
    );
    const backwards = key("Enter", true);
    first.props.searchKey!(backwards as never);
    expect(backwards.preventDefault).toHaveBeenCalledOnce();
    expect(first.jumpMatch).toHaveBeenLastCalledWith(
      [5, 5],
      { mi: 3 },
      "Match 4 of 4",
    );
    const stale = values({ text, q: "heat", mi: 99 });
    expect(stale.props.matchLabel).toBe("4 of 4");
    const forward = key("Enter");
    stale.props.searchKey!(forward as never);
    expect(forward.preventDefault).toHaveBeenCalledOnce();
    expect(stale.jumpMatch).toHaveBeenLastCalledWith(
      [0, 0],
      { mi: 0 },
      "Match 1 of 4",
    );
    expect(first.jump).not.toHaveBeenCalled();
    expect(stale.jump).not.toHaveBeenCalled();
  });

  it("retains active styling on the shared word of overlapping matches", () => {
    const repeated = transcriptText({
      track: track("cue"),
      segments: [segment("s1", 0, 1000, 3000, "heat heat heat")],
      tokens: [],
    });
    const first = values({ text: repeated, q: "heat heat" }).props;
    expect(first.matchLabel).toBe("1 of 2");
    expect(first.chunks[0]!.runs[0]).toMatchObject({ t: "heat heat" });
    expect(first.chunks[0]!.runs[0]!.st).toContain("background:#c9ced6");
    expect(first.chunks[0]!.runs.at(-1)!.st).toContain("background:#e6e8eb");
  });

  it("does not jump for empty or missing results, Escape or composing Enter", () => {
    for (const q of ["", "zebra"]) {
      const { props, jumpMatch } = values({ text, q, mi: 9 });
      expect(props.noMatches).toBe(true);
      props.nextMatch!({} as never);
      props.prevMatch!({} as never);
      props.searchKey!(key("Enter") as never);
      expect(jumpMatch).not.toHaveBeenCalled();
    }
    const { props, searchKey, jumpMatch } = values({ text, q: "heat" });
    const escape = key("Escape");
    const composing = key("Enter", false, true);
    props.searchKey!(escape as never);
    props.searchKey!(composing as never);
    expect(searchKey.mock.calls).toEqual([[escape], [composing]]);
    expect(jumpMatch).not.toHaveBeenCalled();
    expect(composing.preventDefault).not.toHaveBeenCalled();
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

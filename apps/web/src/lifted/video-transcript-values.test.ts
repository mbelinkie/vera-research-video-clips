import { describe, expect, it, vi } from "vitest";

import type { NormalizedTranscript } from "@research-video/contracts";
import {
  allowsOverlappingCueTiming,
  scanProjectKeywords,
  segmentAtTime,
} from "@research-video/transcript";

import {
  caretAfter,
  shiftSelection,
  selectionFromCaptureWords,
  captureHighlight,
  captureTranscriptText,
  initialTranscript,
  norm,
  occ,
  prepareVideoTranscript,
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
    expect(incomplete.W[2]!.boundary?.tokenId).toBe(raw.tokens[2]!.id);
  });

  it("times and follows the measured words when some could not be measured", () => {
    const raw = canonicalFixture(wordTimed());
    raw.track.timingPrecision = "cue";
    raw.tokens = raw.tokens.map((token, i) => {
      const { startMs: _startMs, endMs: _endMs, ...rest } = token;
      return i === 1
        ? { ...rest, alignmentStatus: "unaligned" as const }
        : { ...token, alignmentStatus: "acoustic" as const };
    });
    const text = transcriptText(raw);
    expect(text.wordTimed).toBe(false);
    // A measured word seeks, highlights and selects by its own time.
    expect(seekTarget(text, 2)).toBe(14_600);
    expect(wordAtTime(text, 14.7)).toBe(2);
    expect(selectionFromCaptureWords(raw, text, 2, 3)).toMatchObject({
      transcriptStartMs: 14_600,
      transcriptEndMs: 15_150,
    });
    // An unmeasured one keeps its line's time and is never shown as playing.
    expect(seekTarget(text, 1)).toBe(14_000);
    expect(wordAtTime(text, 14.4)).toBe(-1);
    // It is still picked by itself, with its line's range.
    expect(selectionFromCaptureWords(raw, text, 1, 1)).toMatchObject({
      text: raw.tokens[1]!.text,
      transcriptStartMs: raw.segments[0]!.startMs,
      transcriptEndMs: raw.segments[0]!.endMs,
      timingPrecision: "cue",
    });
  });

  /** Automatic captions where YouTube timed only the words not in `untimed`. */
  function partlyTimed(untimed: number[]) {
    const raw = canonicalFixture(wordTimed());
    raw.track.timingPrecision = "estimated";
    raw.track.source = "youtube-auto";
    raw.tokens = raw.tokens.map((token, i) => {
      const { startMs: _startMs, endMs: _endMs, ...rest } = token;
      return untimed.includes(i)
        ? rest
        : { ...token, endTiming: "derived" as const };
    });
    return raw;
  }

  it("seeks to the caption words that have a start when others in the line have none", () => {
    const raw = partlyTimed([1]);
    const text = transcriptText(raw);
    expect([0, 1, 2, 3].map((i) => seekTarget(text, i))).toEqual([
      14_000, 14_000, 14_600, 14_900,
    ]);
    // Still estimated: no word is shown as playing or called measured.
    expect(text.wordTimed).toBe(false);
    expect(text.W.some((word) => word.measured)).toBe(false);
    expect(wordAtTime(text, 14.7)).toBe(-1);
    expect(selectionFromCaptureWords(raw, text, 2, 3)).toMatchObject({
      transcriptStartMs: 14_600,
      timingPrecision: "estimated",
      endTiming: "derived",
    });
    // An untimed end word keeps the line's range.
    expect(selectionFromCaptureWords(raw, text, 1, 2)).toMatchObject({
      transcriptStartMs: 14_000,
      transcriptEndMs: 15_200,
      timingPrecision: "estimated",
    });
  });

  it("keeps a missed word's caption start after word timing, without calling it measured", () => {
    const raw = partlyTimed([1]);
    raw.track.timingPrecision = "cue";
    raw.track.alignment = {
      artifactId: "fixture",
      fingerprint: "c".repeat(64),
      sourceContentSha256: "a".repeat(64),
    };
    // Word 0 was heard, word 1 never had a start, and the rest were missed,
    // including every word of the second line.
    raw.tokens = raw.tokens.map((token, i) => {
      if (i === 1) return { ...token, alignmentStatus: "unaligned" as const };
      if (i !== 0) return token;
      const { endTiming: _endTiming, ...rest } = token;
      return { ...rest, startMs: 14_050, alignmentStatus: "acoustic" as const };
    });
    const text = transcriptText(raw);
    const first = text.W.findIndex((word) => word.t === "Heat");
    expect([0, 1, 2, 3].map((i) => seekTarget(text, i))).toEqual([
      14_050, 14_000, 14_600, 14_900,
    ]);
    expect(seekTarget(text, first + 1)).toBe(36_300);
    expect(text.W.flatMap((word, i) => (word.measured ? [i] : []))).toEqual([
      0,
    ]);
    expect(text.wordTimed).toBe(false);
    expect(wordAtTime(text, 14.7)).toBe(-1);
    expect(selectionFromCaptureWords(raw, text, 0, 2)).toMatchObject({
      transcriptStartMs: 14_000,
      transcriptEndMs: 15_200,
      timingPrecision: "cue",
    });
  });

  it("does not follow single words from estimated automatic captions", () => {
    const raw = canonicalFixture(wordTimed());
    raw.track.timingPrecision = "estimated";
    raw.track.source = "youtube-auto";
    raw.tokens = raw.tokens.map((token) => ({
      ...token,
      endTiming: "derived",
    }));
    expect(wordAtTime(transcriptText(raw), 14.7)).toBe(-1);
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

  it.each([
    {
      phrase: "Canopy",
      language: "en",
      cue: "Canopy and post-canopy.",
      words: ["Canopy", "and", "post-canopy."],
      count: 2,
      range: [2, 2],
      startMs: 2200,
    },
    {
      phrase: "新能源",
      language: "zh",
      cue: "新能源",
      words: ["新", "能源"],
      count: 1,
      range: [0, 1],
      startMs: 1000,
    },
  ])(
    "agrees with the Sources scanner and jumps to $phrase",
    async ({ phrase, language, cue, words, count, range, startMs }) => {
      const id = (n: number) =>
        `019fbb95-cd76-7920-93fa-e23ba755ee${String(n).padStart(2, "0")}`;
      const line = { ...segment(id(2), 0, 1000, 3000, cue), trackId: id(1) };
      const transcript: NormalizedTranscript = {
        track: {
          ...track("word"),
          id: id(1),
          kind: "original",
          source: "fixture",
          language,
        },
        segments: [line],
        tokens: words.map((text, ordinal) => ({
          id: id(10 + ordinal),
          segmentId: line.id,
          ordinal,
          text,
          startMs: 1000 + ordinal * 600,
          endMs: 1500 + ordinal * 600,
        })),
      };
      const scan = await scanProjectKeywords({
        projectId: id(3),
        projectVideoId: id(4),
        transcriptVersionId: id(5),
        keywordSetVersion: 1,
        tracks: [transcript],
        aliases: [{ keywordId: id(6), aliasId: id(7), language, phrase }],
      });
      const text = transcriptText(transcript);
      const { props, jump } = values({ text });
      const next =
        count > 1 ? { kwOn: phrase, kwAt: { [phrase]: count - 2 } } : {};
      const input = {
        text,
        keywords: [phrase],
        clips: undefined,
        ph: 0,
        playing: false,
      };
      const reader = videoTranscriptValues(
        input,
        { ...initialTranscript, ...next },
        { ...props, jump, jumpMatch: vi.fn() },
      );
      expect(scan.occurrenceCount).toBe(count);
      expect(
        prepareVideoTranscript(input, initialTranscript).hits[0]?.os,
      ).toHaveLength(scan.occurrenceCount);
      reader.kwChips[0]!.jump!({} as never);
      expect(jump).toHaveBeenCalledWith(
        range,
        { kwOn: phrase, kwAt: { [phrase]: count - 1 } },
        `${phrase}, ${count} of ${count}`,
      );
      expect(scan.artifact.occurrences.at(-1)?.startMs).toBe(startMs);
      expect(seekTarget(text, jump.mock.calls[0]![0][0])).toBe(startMs);
    },
  );

  it("maps keyword phrases across multiple terms inside a display word", () => {
    const text = transcriptText({
      track: track("cue"),
      segments: [segment("s1", 0, 1000, 3000, "Canopy and post-canopy.")],
      tokens: [],
    });
    const matches = prepareVideoTranscript(
      { text, keywords: ["post-canopy", "canopy and post"], clips: undefined },
      initialTranscript,
    ).hits;
    expect(matches.map(({ os }) => os)).toEqual([[[2, 2]], [[0, 2]]]);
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
  it.each(["manual-import", "translated"] as const)(
    "does not invent a no-speech gap inside overlapping %s subtitle cues",
    (source) => {
      const raw = canonicalFixture({
        track: track("cue"),
        segments: [
          segment("long", 0, 0, 20000, "Long cue"),
          segment("nested", 1, 1000, 2000, "Nested cue"),
          segment("inside", 2, 10000, 11000, "Still speaking"),
          segment("later", 3, 30000, 31000, "Later"),
        ],
        tokens: [],
      });
      raw.track.source = source;
      const overlapping = transcriptText(raw);
      expect(overlapping.W.filter((word) => word.gap)).toEqual([
        expect.objectContaining({ s: 20, e: 30 }),
      ]);
      expect(overlapping.VSENT[1]?.pause).toBe(0);
      expect(
        segmentAtTime(
          raw.segments,
          15000,
          allowsOverlappingCueTiming(raw.track),
        )?.text,
      ).toBe("Long cue");
      expect(
        segmentAtTime(
          raw.segments,
          25000,
          allowsOverlappingCueTiming(raw.track),
        ),
      ).toBeUndefined();
      expect(
        allowsOverlappingCueTiming({ ...raw.track, source: "youtube-auto" }),
      ).toBe(false);
      expect(wordAtTime(overlapping, 10.5)).toBe(-1);
      expect(selectionFromCaptureWords(raw, overlapping, 0, 3)).toMatchObject({
        transcriptStartMs: 0,
        transcriptEndMs: 20000,
        exportEndMs: 20000,
        timingPrecision: "cue",
        text: "Long cue Nested cue",
      });
    },
  );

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
  it("keeps just the picked words of a caption, at the caption's times", () => {
    const raw = canonicalFixture(wordTimed());
    raw.track.timingPrecision = "cue";
    raw.tokens = raw.tokens.map(
      ({ startMs: _startMs, endMs: _endMs, ...token }) => token,
    );
    const text = transcriptText(raw);
    const selected = selectionFromCaptureWords(raw, text, 2, 1)!;
    expect(selected).toMatchObject({
      firstTokenId: raw.tokens[1]!.id,
      lastTokenId: raw.tokens[2]!.id,
      text: `${raw.tokens[1]!.text} ${raw.tokens[2]!.text}`,
      transcriptStartMs: raw.segments[0]!.startMs,
      transcriptEndMs: raw.segments[0]!.endMs,
      timingPrecision: "cue",
    });
    const marks = {
      inMs: selected.transcriptStartMs,
      outMs: selected.transcriptEndMs,
    };
    // The words picked are the ones marked, not everything in that range.
    expect(captureHighlight(text.W, marks, selected)).toEqual([1, 2]);
    expect(captureHighlight(text.W, marks)![0]).toBe(0);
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

describe("playback run preparation", () => {
  it("rebuilds only the active chunk and restores its original overlays when playback moves", () => {
    const text = transcriptText(wordTimed());
    const state = { ...initialTranscript, q: "canopy", tf: true, caret: 0 };
    const prepared = prepareVideoTranscript(
      {
        text,
        keywords: ["Heat island", "canopy"],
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
        userId: "me",
        marks: { inMs: 14_000, outMs: 14_300 },
      },
      state,
    );
    const idle = prepared.chunksAt(-1);
    const first = prepared.chunksAt(2);
    expect(first[0]).not.toBe(idle[0]);
    expect(first[0]!.runs.find((r) => r.t === "canopy")?.st).toContain(
      "background:#dfe3e8",
    );
    expect(first[1]).toBe(idle[1]);
    expect(first[2]).toBe(idle[2]);
    const last = prepared.chunksAt(6);
    expect(last[0]).toBe(idle[0]);
    expect(last[1]).toBe(idle[1]);
    expect(last[2]).not.toBe(idle[2]);
    expect(last[2]!.runs.find((r) => r.t === "island")?.st).toContain(
      "background:#dfe3e8",
    );
    expect(last[0]!.runs.find((r) => r.t === "canopy")?.st).toContain(
      "background:#c9ced6",
    );
    expect(last[0]!.runs[0]!.st).toContain("background:#b9d3f5");
    expect(last[0]!.runs[0]!.st).toContain("border-bottom:2px solid #c49b50");
    expect(prepared.chunksAt(-1)).toBe(idle);
  });

  it("bounds word reads during distant playback ticks in a three-hour document", () => {
    const count = 30_000;
    const W = Array.from({ length: count }, (_, i) => ({
      t: "word",
      n: "word",
      s: i * 0.36,
      e: (i + 1) * 0.36,
      measured: true as const,
    }));
    let wordReads = 0;
    const text = {
      W: new Proxy(W, {
        get(target, prop, receiver) {
          if (typeof prop === "string" && /^\d+$/u.test(prop)) wordReads++;
          return Reflect.get(target, prop, receiver);
        },
      }),
      WC: W.map((_, i) => i * 5),
      VSENT: Array.from({ length: count / 10 }, (_, i) => ({
        first: i * 10,
        last: i * 10 + 9,
        s: i * 3.6,
        e: (i + 1) * 3.6,
        pause: 0,
        txt: "word ".repeat(9) + "word",
      })),
      wordTimed: true,
    };
    const input = { text, keywords: ["word"], clips: undefined };
    const state = { ...initialTranscript, q: "word" };
    const prepared = prepareVideoTranscript(input, state);
    expect(wordReads).toBeGreaterThan(count);
    const idle = prepared.chunksAt(-1);
    for (const word of [0, 109, 15_000, 29_999, 0]) {
      wordReads = 0;
      const active = prepared.chunksAt(word);
      expect(wordReads).toBeLessThan(2_000);
      expect(active.filter((chunk, i) => chunk !== idle[i])).toHaveLength(1);
      expect(
        active
          .flatMap((chunk) => chunk.runs)
          .filter((run) => run.st.includes("background:#dfe3e8")),
      ).toEqual([expect.objectContaining({ c: text.WC[word], t: "word" })]);
    }
  });
});

describe("prepared capture transcript words", () => {
  it("reuses exact prepared text without substituting a different or held transcript", () => {
    const transcript = wordTimed();
    const text = transcriptText(transcript);
    const prepared = { state: "ready" as const, transcript, text };
    expect(captureTranscriptText(transcript, prepared)).toBe(text);
    const other = {
      ...transcript,
      tokens: transcript.tokens.map((token, i) =>
        i === 0 ? { ...token, text: "Different" } : token,
      ),
    };
    expect(captureTranscriptText(other, prepared)).not.toBe(text);
    expect(captureTranscriptText(other, prepared)?.W[0]?.t).toBe("Different");
    expect(captureTranscriptText(undefined, prepared)).toBeUndefined();
  });
});

it("does not rescan a long transcript for every clip when preparing logged highlights", () => {
  const text = transcriptText(wordTimed());
  let reads = 0;
  text.W = Array.from({ length: 30000 }, (_, i) => ({
    t: "word",
    n: "word",
    get s() {
      reads++;
      return i;
    },
    e: i + 1,
  }));
  const clips = Array.from({ length: 400 }, (_, i) => ({
    id: String(i),
    startMs: i * 50000,
    endMs: i * 50000 + 1000,
    createdBy: "reader",
    createdAt: "2026-12-29",
    notes: "",
  }));
  prepareVideoTranscript(
    { text, keywords: [], clips, userId: "reader" },
    initialTranscript,
  );
  expect(reads).toBeLessThan(text.W.length * 5);
});

import { describe, expect, it } from "vitest";

import bilingual from "../../../tests/fixtures/transcripts/spanish-bilingual.json" with { type: "json" };
import multilingual from "../../../tests/fixtures/transcripts/romanian-multilingual.json" with { type: "json" };
import autoTimed from "../../../tests/fixtures/transcripts/auto-word-timed.json" with { type: "json" };
import cue from "../../../tests/fixtures/transcripts/english-cue.json" with { type: "json" };
import { normalizeTranscriptFixture } from "../../../packages/transcript/src/index.ts";
import {
  ClipEvidenceTracksResponseSchema,
  DesktopApiResponseSchema,
  NormalizedTranscriptSchema,
  PublishedClipEvidenceTracksSchema,
  TranscriptTokenSchema,
  encodeCompactClipEvidence,
  isKnownValidToken,
  type NormalizedTranscript,
  type PublishedClipEvidenceTracks,
} from "./index.ts";

const id = (n: number) =>
  `019fbd01-1c70-72ea-8dbc-${n.toString().padStart(12, "0")}`;
const track = {
  id: id(1),
  videoId: "M7lc1UVf-VE",
  language: "en",
  kind: "english" as const,
  source: "youtube-manual" as const,
  provider: "fixture",
  timingPrecision: "word" as const,
  schemaVersion: 1,
  contentSha256: "0".repeat(64),
  version: 1,
};
const segment = (n: number, own = id(100 + n)) => ({
  id: own,
  trackId: track.id,
  ordinal: n,
  startMs: n * 1_000,
  endMs: n * 1_000 + 900,
  text: `Caption ${n}`,
});
const publication = (
  english: NormalizedTranscript,
  rest: Partial<PublishedClipEvidenceTracks> = {},
): PublishedClipEvidenceTracks => ({
  transcriptVersionId: id(2),
  preferredLanguage: "en",
  english,
  ...rest,
});
/** What the page gets: the encoder's output as JSON text, read back. */
const send = (tracks: PublishedClipEvidenceTracks) =>
  JSON.parse(JSON.stringify(encodeCompactClipEvidence(tracks)));
const small = NormalizedTranscriptSchema.parse({
  track,
  segments: [segment(0), segment(1)],
  tokens: [0, 1, 2, 3].map((n) => ({
    id: id(200 + n),
    segmentId: id(100 + (n >> 1)),
    ordinal: n % 2,
    text: `word${n}`,
    startMs: n * 400,
    endMs: n * 400 + 300,
  })),
});

describe("compact clip evidence (#777)", () => {
  it("sends one English track once, and reads it back as one object", () => {
    const sent = send(publication(small, { original: small }));
    expect(sent.original).toBe("english");
    expect(JSON.stringify(sent).match(/word2/g)).toHaveLength(1);
    const read = ClipEvidenceTracksResponseSchema.parse(sent);
    expect(read).toStrictEqual(publication(small, { original: small }));
    expect(read.original).toBe(read.english);
  });

  it("keeps a translation beside an English track sent once", () => {
    const tracks = publication(small, {
      original: small,
      preferredLanguage: "es",
      preferred: {
        ...small,
        track: {
          ...small.track,
          id: id(9),
          language: "es",
          kind: "translation",
          sourceTrackId: track.id,
        },
      },
      preferredTranslationVersionId: id(3),
    });
    const read = ClipEvidenceTracksResponseSchema.parse(send(tracks));
    expect(read).toStrictEqual(tracks);
    expect(read.original).toBe(read.english);
    expect(read.preferred!.tokens).not.toBe(read.english.tokens);
  });

  it("keeps every separate track separate, and a missing original missing", () => {
    for (const fixture of [bilingual, multilingual]) {
      const english = normalizeTranscriptFixture(fixture.english);
      const original = normalizeTranscriptFixture(fixture.original);
      const tracks = publication(english, {
        original,
        preferred: { ...original, track: { ...original.track, id: id(9) } },
        preferredTranslationVersionId: id(3),
        preferredLanguage: "es-MX",
      });
      const sent = send(tracks);
      expect(sent.original.track.id).toBe(original.track.id);
      expect(ClipEvidenceTracksResponseSchema.parse(sent)).toStrictEqual(
        tracks,
      );
    }
    expect(
      ClipEvidenceTracksResponseSchema.parse(send(publication(small))),
    ).not.toHaveProperty("original");
    // An equal copy is not known to be the same track, so it is sent.
    expect(
      send(publication(small, { original: structuredClone(small) })).original,
    ).toMatchObject({ track: { id: track.id } });
  });

  it("carries every valid word exactly", () => {
    const odd = NormalizedTranscriptSchema.parse({
      track: { ...track, timingPrecision: "cue" },
      // Two captions with one ID, and one no word belongs to.
      segments: [segment(0), segment(1, id(100)), segment(2)],
      tokens: [
        { ordinal: 7, text: " padded ", startMs: 5 },
        { ordinal: 0, text: "end only", endMs: 5 },
        { ordinal: 0, text: "none" },
        {
          ordinal: 1,
          text: "derived",
          startMs: 0,
          endMs: 1,
          endTiming: "derived",
        },
        {
          ordinal: 1,
          text: "measured",
          startMs: 0,
          endMs: 1,
          alignmentStatus: "acoustic",
          timingConfidence: 0.1234567890123,
        },
        { ordinal: 2, text: "missed", alignmentStatus: "unaligned" },
        { ordinal: 2, text: "zero", timingConfidence: 0 },
      ].map((token, n) => ({
        id: id(300 + n),
        // Runs that come back to a caption, and one that is not listed.
        segmentId: [100, 102, 100, 555, 555, 102, 100].map(id)[n]!,
        ...token,
      })),
    });
    const empty = { ...small, segments: [], tokens: [] };
    for (const transcript of [
      odd,
      empty,
      { ...small, tokens: [] },
      normalizeTranscriptFixture(autoTimed),
      normalizeTranscriptFixture(cue),
    ])
      expect(
        ClipEvidenceTracksResponseSchema.parse(send(publication(transcript))),
      ).toStrictEqual(publication(transcript));
  });

  it("still reads the form an older API sends", () => {
    const full = JSON.parse(
      JSON.stringify(publication(small, { original: small })),
    );
    expect(ClipEvidenceTracksResponseSchema.parse(full)).toStrictEqual(
      PublishedClipEvidenceTracksSchema.parse(full),
    );
    for (const bad of [
      null,
      "compact",
      {},
      { ...full, extra: 1 },
      { ...full, english: { ...full.english, segments: undefined } },
      { ...full, form: "later" },
    ])
      expect(ClipEvidenceTracksResponseSchema.safeParse(bad).success).toBe(
        false,
      );
  });

  it("refuses what the normal form refuses, and columns that do not fit", () => {
    type Sent = ReturnType<typeof send>;
    const breaks: Record<string, (sent: Sent) => void> = {
      "short column": (sent) => sent.english.words.text.pop(),
      "missing column": (sent) => delete sent.english.words.endMs,
      "missing words": (sent) => delete sent.english.words,
      "missing word id": (sent) => (sent.english.words.id[1] = null),
      "malformed word id": (sent) => (sent.english.words.id[1] = "word-1"),
      "empty word": (sent) => (sent.english.words.text[1] = ""),
      "end before start": (sent) => (sent.english.words.endMs[3] = 1),
      "fractional start": (sent) => (sent.english.words.startMs[0] = 0.5),
      "acoustic without times": (sent) => {
        sent.english.words.alignmentStatus = Array(4).fill("acoustic");
        sent.english.words.startMs[2] = null;
      },
      "unknown alignment": (sent) =>
        (sent.english.words.alignmentStatus = Array(4).fill("guessed")),
      "caption out of range": (sent) => (sent.english.words.runs[1][0] = 2),
      "malformed caption id": (sent) => (sent.english.words.runs[1][0] = "x"),
      "huge run": (sent) => (sent.english.words.runs[1][1] = 1e12),
      "negative run": (sent) =>
        (sent.english.words.runs = [
          [0, 5],
          [1, -1],
        ]),
      "missing run": (sent) => sent.english.words.runs.pop(),
      "caption without text": (sent) => (sent.english.segments[1].text = " "),
      "caption not an object": (sent) => (sent.english.segments[1] = null),
      "bad track": (sent) => (sent.english.track.kind = "other"),
      "unknown top-level key": (sent) => (sent.extra = 1),
      "bad original": (sent) => (sent.original = "preferred"),
      "original without words": (sent) =>
        (sent.original = { track, segments: [] }),
      "translation without its version": (sent) =>
        (sent.preferred = sent.english),
    };
    expect(
      ClipEvidenceTracksResponseSchema.safeParse(send(publication(small)))
        .success,
    ).toBe(true);
    for (const [name, change] of Object.entries(breaks)) {
      const sent = send(publication(small, { original: small }));
      change(sent);
      const result = ClipEvidenceTracksResponseSchema.safeParse(sent);
      expect(result.success, name).toBe(false);
      expect(result.error!.issues.length, name).toBeGreaterThan(0);
    }
  });

  it("ignores a column a later API adds, as it does today", () => {
    const sent = send(publication(small));
    sent.english.words.speaker = ["a", "a", "b", "b"];
    sent.english.later = true;
    expect(ClipEvidenceTracksResponseSchema.parse(sent)).toStrictEqual(
      publication(small),
    );
  });

  it("does not send an invalid publication", () => {
    const invalid = {
      ...small,
      tokens: [{ ...small.tokens[0]!, endMs: 0, startMs: 5 }],
    };
    expect(() =>
      encodeCompactClipEvidence(publication(invalid, { original: invalid })),
    ).toThrow();
  });

  it("knows a word is valid only when the schema accepts it unchanged", () => {
    const values: Record<string, unknown[]> = {
      id: [id(1), id(1).toUpperCase(), "", "x", ` ${id(1)}`, `${id(1)}\n`, 5],
      segmentId: [
        id(2),
        "00000000-0000-0000-0000-000000000000",
        "ffffffff-ffff-ffff-ffff-ffffffffffff",
        "019fbd01-1c70-92ea-8dbc-000000000001",
        "019fbd01-1c70-72ea-0dbc-000000000001",
        null,
      ],
      ordinal: [0, 3, -0, -1, 0.5, 2 ** 53, NaN, Infinity, "0"],
      text: ["word", " ", "", "\u0000", 4],
      startMs: [undefined, 0, 5, 1.5, -1, 2 ** 53, NaN, null, "5"],
      endMs: [undefined, 0, 1, 5, 6, 6.5, -1, Infinity, null],
      endTiming: [undefined, "derived", "measured", null],
      timingConfidence: [undefined, 0, 1, 0.5, 1.01, -0.1, NaN, "1"],
      alignmentStatus: [undefined, "acoustic", "unaligned", "other", null],
    };
    // A field added to the schema has to be added above, and to the check.
    expect(Object.keys(values)).toEqual(
      Object.keys(TranscriptTokenSchema.shape),
    );
    let state = 777;
    const next = (count: number) => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return (state >>> 8) % count;
    };
    const names = Object.keys(values);
    let valid = 0;
    let invalid = 0;
    for (let round = 0; round < 40_000; round++) {
      const token: Record<string, unknown> = {
        id: id(1),
        segmentId: id(2),
        ordinal: 0,
        text: "word",
      };
      for (let changes = next(6); changes > 0; changes--) {
        const name = names[next(names.length)]!;
        const value = values[name]![next(values[name]!.length)];
        if (value === undefined) delete token[name];
        else token[name] = value;
      }
      const schema = TranscriptTokenSchema.safeParse(token);
      expect(isKnownValidToken(token), JSON.stringify(token)).toBe(
        schema.success,
      );
      if (schema.success) {
        valid++;
        expect(schema.data).toStrictEqual(token);
      } else invalid++;
    }
    expect(Math.min(valid, invalid)).toBeGreaterThan(5_000);
  });

  it("fits a three-hour English transcript through the Mac app's limit", () => {
    // Six words a caption, every word measured: 30,000 in three hours.
    const segments = Array.from({ length: 5_000 }, (_, n) => ({
      ...segment(n),
      startMs: n * 2_160,
      endMs: n * 2_160 + 2_160,
      text: "words words words words words words",
    }));
    const tokens = Array.from({ length: 30_000 }, (_, n) => ({
      id: id(100_000 + n),
      segmentId: segments[Math.floor(n / 6)]!.id,
      ordinal: n % 6,
      text: "words",
      startMs: n * 360,
      endMs: n * 360 + 360,
      alignmentStatus: "acoustic" as const,
    }));
    const english = NormalizedTranscriptSchema.parse({
      track,
      segments,
      tokens,
    });
    const tracks = publication(english, { original: english });
    const reply = (value: unknown) =>
      DesktopApiResponseSchema.safeParse({
        status: 200,
        body: JSON.stringify(value),
      }).success;
    expect(reply(tracks)).toBe(false);
    expect(reply(encodeCompactClipEvidence(tracks))).toBe(true);
  });
});

import { describe, expect, it } from "vitest";
import {
  NormalizedTranscriptSchema,
  PublishedClipEvidenceTracksSchema,
  type NormalizedTranscript,
} from "@research-video/contracts";
import { deriveTranscriptSelection } from "@research-video/transcript";

import { draftFromSelection, draftWithMark } from "./youtube-source-view.tsx";
import {
  draftWithWordTiming,
  isWordTimingUpgrade,
} from "./transcript-timing-upgrade.ts";

const id = (n: number) =>
  "11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0");
const lines = ["We measured canopy cover", "Heat island data"];

/** Automatic captions: word starts from YouTube, ends only derived. */
function captions(): NormalizedTranscript {
  return NormalizedTranscriptSchema.parse({
    track: {
      id: id(1),
      videoId: "M7lc1UVf-VE",
      language: "en",
      kind: "english",
      source: "youtube-auto",
      provider: "fixture",
      timingPrecision: "estimated",
      schemaVersion: 1,
      contentSha256: "a".repeat(64),
      version: 1,
    },
    segments: lines.map((text, i) => ({
      id: id(10 + i),
      trackId: id(1),
      ordinal: i,
      startMs: 10_000 * (i + 1),
      endMs: 10_000 * (i + 1) + 4_000,
      text,
    })),
    tokens: lines.flatMap((line, i) =>
      line.split(" ").map((text, k) => ({
        id: id(100 + i * 10 + k),
        segmentId: id(10 + i),
        ordinal: i * 10 + k,
        text,
        startMs: 10_000 * (i + 1) + k * 1_000,
        endMs: 10_000 * (i + 1) + k * 1_000 + 1_000,
        endTiming: "derived",
      })),
    ),
  });
}

/** The same words with measured times 150 ms later, minus any unheard ones. */
function timed(unheard: string[] = []): NormalizedTranscript {
  const base = captions();
  return NormalizedTranscriptSchema.parse({
    track: {
      ...base.track,
      id: id(2),
      version: 2,
      contentSha256: "b".repeat(64),
      timingPrecision: unheard.length ? "cue" : "word",
      alignment: {
        artifactId: "vera-word-timing/fixture",
        fingerprint: "c".repeat(64),
        sourceContentSha256: base.track.contentSha256,
      },
    },
    segments: base.segments.map((segment) => ({
      ...segment,
      trackId: id(2),
    })),
    tokens: base.tokens.map(
      ({ endTiming: _endTiming, startMs, endMs, ...token }) =>
        unheard.includes(token.text)
          ? { ...token, alignmentStatus: "unaligned" }
          : {
              ...token,
              startMs: startMs! + 150,
              endMs: endMs! - 200,
              alignmentStatus: "acoustic",
            },
    ),
  });
}

const publish = (n: number, transcript: NormalizedTranscript) =>
  PublishedClipEvidenceTracksSchema.parse({
    transcriptVersionId: id(n),
    preferredLanguage: "en",
    english: transcript,
    original: transcript,
  });

const pick = (transcript: NormalizedTranscript, first: number, last: number) =>
  deriveTranscriptSelection({
    transcript,
    anchor: { segmentId: id(10), tokenId: id(100 + first) },
    focus: { segmentId: id(10), tokenId: id(100 + last) },
  });

describe("word timing upgrade", () => {
  it("recognizes the same captions with measured times", () => {
    expect(
      isWordTimingUpgrade(publish(50, captions()), publish(51, timed())),
    ).toBe(true);
    expect(
      isWordTimingUpgrade(
        publish(50, captions()),
        publish(51, timed(["cover"])),
      ),
    ).toBe(true);
  });

  it.each<[string, (next: NormalizedTranscript) => void]>([
    [
      "other source text",
      (n) => void (n.track.alignment!.sourceContentSha256 = "d".repeat(64)),
    ],
    ["no alignment", (n) => void delete n.track.alignment],
    ["another video", (n) => void (n.track.videoId = "abcdefghijk")],
    ["a changed line", (n) => void (n.segments[0]!.text = "We measured cover")],
    ["a moved line", (n) => void (n.segments[1]!.startMs += 1)],
    ["a missing line", (n) => void n.segments.pop()],
    ["a changed word", (n) => void (n.tokens[1]!.text = "measure")],
    ["a renamed word", (n) => void (n.tokens[1]!.id = id(999))],
  ])("does not treat %s as a timing upgrade", (_name, change) => {
    const next = timed();
    change(next);
    expect(
      isWordTimingUpgrade(publish(50, captions()), publish(51, next)),
    ).toBe(false);
  });

  it("does not carry a draft across a change of preferred language or translation", () => {
    const before = publish(50, captions());
    const after = publish(51, timed());
    expect(
      isWordTimingUpgrade(before, { ...after, preferredLanguage: "es" }),
    ).toBe(false);
    expect(
      isWordTimingUpgrade(before, {
        ...after,
        preferred: after.english,
        preferredTranslationVersionId: id(60),
      }),
    ).toBe(false);
  });

  it("moves the selected passage and its marks to the measured times", () => {
    const next = timed();
    const draft = draftWithWordTiming(
      draftFromSelection(pick(captions(), 1, 2)),
      next,
    );
    expect(draft).toEqual(draftFromSelection(pick(next, 1, 2)));
    expect(draft.marks).toEqual({ inMs: 11_150, outMs: 12_800 });
    expect(draft.selection?.text).toBe("measured canopy");
  });

  it("falls back to the whole line when an end word could not be measured", () => {
    const next = timed(["canopy"]);
    const draft = draftWithWordTiming(
      draftFromSelection(pick(captions(), 1, 2)),
      next,
    );
    expect(draft.marks).toEqual({ inMs: 10_000, outMs: 14_000 });
    expect(draft.selection).toMatchObject({
      // What selecting that word again would give: text and range agree.
      text: "We measured canopy cover",
      timingPrecision: "cue",
    });
  });

  it("keeps a time the researcher is still typing", () => {
    const draft = {
      ...draftFromSelection(pick(captions(), 1, 2)),
      inText: "0:1",
    };
    expect(draftWithWordTiming(draft, timed()).inText).toBe("0:1");
  });

  it("leaves a manual range exactly as it was", () => {
    const draft = draftWithMark(
      draftFromSelection(pick(captions(), 1, 2)),
      "in",
      10_500,
    );
    expect(draftWithWordTiming(draft, timed())).toBe(draft);
  });
});

import { describe, expect, it } from "vitest";
import {
  NormalizedTranscriptSchema,
  PublishedClipEvidenceTracksSchema,
  type NormalizedTranscript,
} from "@research-video/contracts";
import { deriveTranscriptSelection } from "@research-video/transcript";

import { CaptureExpiryDraft } from "./capture-expiry-draft.ts";
import { draftFromSelection, draftWithMark } from "./youtube-source-view.tsx";
import {
  draftWithWordTiming,
  expiryTimingSnapshot,
  recoverExpirySelection,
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

  it("keeps the picked words at the line's times when an end word could not be measured", () => {
    const next = timed(["canopy"]);
    const draft = draftWithWordTiming(
      draftFromSelection(pick(captions(), 1, 2)),
      next,
    );
    expect(draft.marks).toEqual({ inMs: 10_000, outMs: 14_000 });
    expect(draft.selection).toMatchObject({
      text: "measured canopy",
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

describe("expiry across timing publication", () => {
  it("retains the authorized snapshot when timing arrives during expiry", () => {
    const base = captions();
    const before = publish(50, base);
    const selection = pick(base, 1, 2);
    const draft = {
      projectId: "project",
      sourceId: "source",
      videoId: base.track.videoId,
      publication: "caption",
      selection,
      timingPublication: expiryTimingSnapshot(base, before, selection)!,
      description: "  context\n日本語  ",
      topics: "one, two ",
    };
    const recovery = new CaptureExpiryDraft();
    recovery.record(1, "alice", draft, 7);
    recovery.expire(1, "alice");
    const next = timed();
    const after = publish(51, next);
    recovery.admit(2, "alice", "project", true, 7);
    const identity = { ...draft, publication: after.transcriptVersionId };
    const restored = recovery.take(2, "alice", identity, 7);
    expect(restored).toEqual({ kind: "changed", draft });
    if (restored?.kind !== "changed")
      throw new Error("Expected changed recovery");
    expect(restored?.draft.description).toBe(draft.description);
    expect(restored?.draft.topics).toBe(draft.topics);
    const mapped = recoverExpirySelection(
      restored!.draft,
      identity.publication,
      next,
      after,
    );
    expect(mapped).toEqual(pick(next, 1, 2));
    expect(mapped).toMatchObject({
      trackId: next.track.id,
      transcriptVersion: next.track.version,
      text: "measured canopy",
      timingPrecision: "word",
      transcriptStartMs: 11150,
      transcriptEndMs: 12800,
    });
    expect(recovery.take(2, "alice", identity, 7)).toBeUndefined();
  });
  function prior() {
    const base = captions();
    const before = publish(50, base);
    const selection = pick(base, 1, 2);
    const timingPublication = expiryTimingSnapshot(base, before, selection)!;
    expect(timingPublication).toBe(before);
    return { publication: "caption", selection, timingPublication };
  }

  it("preserves token endpoints with truthful cue fallback", () => {
    const next = timed(["canopy"]);
    const mapped = recoverExpirySelection(
      prior(),
      "timed",
      next,
      publish(51, next),
    );
    expect(mapped).toEqual(pick(next, 1, 2));
    expect(mapped).toMatchObject({
      firstTokenId: id(101),
      lastTokenId: id(102),
      text: "measured canopy",
      timingPrecision: "cue",
      transcriptStartMs: 10000,
      transcriptEndMs: 14000,
    });
  });

  it("selects the original occurrence, never the first matching phrase", () => {
    const base = captions();
    const next = timed();
    for (const transcript of [base, next]) {
      transcript.segments[1]!.text = "measured canopy data";
      transcript.tokens[4]!.text = "measured";
      transcript.tokens[5]!.text = "canopy";
    }
    const selectSecond = (transcript: NormalizedTranscript) =>
      deriveTranscriptSelection({
        transcript,
        anchor: { segmentId: id(11), tokenId: id(110) },
        focus: { segmentId: id(11), tokenId: id(111) },
      });
    const selection = selectSecond(base);
    const before = publish(50, base);
    const mapped = recoverExpirySelection(
      {
        publication: "caption",
        selection,
        timingPublication: expiryTimingSnapshot(base, before, selection)!,
      },
      "timed",
      next,
      publish(51, next),
    );
    expect(mapped).toEqual(selectSecond(next));
    expect(mapped).toMatchObject({
      text: "measured canopy",
      transcriptStartMs: 20150,
      firstTokenId: id(110),
    });
  });

  it.each<[string, (next: NormalizedTranscript) => void]>([
    [
      "wrong hash",
      (n) => void (n.track.alignment!.sourceContentSha256 = "d".repeat(64)),
    ],
    ["changed words", (n) => void (n.tokens[1]!.text = "different")],
    ["renamed boundary", (n) => void (n.tokens[1]!.id = id(999))],
    [
      "reordered tokens",
      (n) => {
        [n.tokens[1]!.ordinal, n.tokens[2]!.ordinal] = [
          n.tokens[2]!.ordinal,
          n.tokens[1]!.ordinal,
        ];
      },
    ],
    [
      "reordered cues",
      (n) => {
        [n.segments[0]!.ordinal, n.segments[1]!.ordinal] = [
          n.segments[1]!.ordinal,
          n.segments[0]!.ordinal,
        ];
      },
    ],
    [
      "reordered tokens outside the selected passage",
      (n) => {
        [n.tokens[4]!.ordinal, n.tokens[5]!.ordinal] = [
          n.tokens[5]!.ordinal,
          n.tokens[4]!.ordinal,
        ];
      },
    ],
    ["no timing lineage", (n) => void delete n.track.alignment],
  ])("retains metadata only for %s", (_name, change) => {
    const next = timed();
    change(next);
    expect(
      recoverExpirySelection(prior(), "changed", next, publish(51, next)),
    ).toBeUndefined();
  });

  it("refuses stale, malformed or foreign selections and display tracks", () => {
    const old = prior();
    const next = timed();
    const after = publish(51, next);
    for (const selection of [
      { ...old.selection, trackId: id(999) },
      { ...old.selection, transcriptVersion: 99 },
      { ...old.selection, firstTokenId: id(999) },
      { ...old.selection, text: "different words" },
    ]) {
      expect(
        recoverExpirySelection({ ...old, selection }, "timed", next, after),
      ).toBeUndefined();
    }
    expect(
      recoverExpirySelection(
        { publication: old.publication, selection: old.selection },
        "timed",
        next,
        after,
      ),
    ).toBeUndefined();
    expect(
      recoverExpirySelection(old, "timed", captions(), after),
    ).toBeUndefined();
    expect(
      recoverExpirySelection(
        old,
        "timed",
        { ...next, track: { ...next.track, contentSha256: "d".repeat(64) } },
        after,
      ),
    ).toBeUndefined();
    expect(
      expiryTimingSnapshot(captions(), old.timingPublication, {
        ...old.selection,
        trackId: id(999),
      }),
    ).toBeUndefined();
    expect(
      expiryTimingSnapshot(next, old.timingPublication, old.selection),
    ).toBeUndefined();
    expect(expiryTimingSnapshot(next, after, pick(next, 1, 2))).toBeUndefined();
  });

  it("refuses translated promotion but preserves an exact verified publication candidate", () => {
    const base = captions();
    const before = publish(50, base);
    const selection = pick(base, 1, 2);
    const translated = {
      ...before,
      preferred: before.english,
      preferredTranslationVersionId: id(60),
    };
    expect(expiryTimingSnapshot(base, translated, selection)).toBeUndefined();
    const next = timed();
    const after = {
      ...publish(51, next),
      preferred: next,
      preferredTranslationVersionId: id(61),
    };
    expect(
      recoverExpirySelection(prior(), "timed", next, after),
    ).toBeUndefined();
    expect(
      recoverExpirySelection(
        { publication: "translated", selection },
        "translated",
        base,
        translated,
      ),
    ).toBe(selection);
  });
});

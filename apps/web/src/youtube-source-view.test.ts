import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { YouTubeSourceDetailsSchema } from "@research-video/contracts";
import { describe, expect, it, vi } from "vitest";
import { currentPlaybackVideoId } from "./scoped-youtube-playback.ts";

import {
  parseYouTubeSourceReceipt,
  applyPendingSourceSeek,
  cueSourceMoment,
  draftFromSelection,
  draftWithMark,
  draftFromMoment,
  emptyCaptureDraft,
  sourceReceiptReturnTo,
  verifyVideoDetails,
  YouTubeSourceReasons,
} from "./youtube-source-view.tsx";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";

describe("YouTube source receipts", () => {
  it("accepts only a validated project/source pair", () => {
    expect(
      parseYouTubeSourceReceipt(`?projectId=${projectId}&sourceId=${sourceId}`),
    ).toEqual({ projectId, sourceId });
    expect(parseYouTubeSourceReceipt("?projectId=other&sourceId=source")).toBe(
      undefined,
    );
  });

  it("preserves only the validated source query for hosted sign-in", () => {
    expect(
      sourceReceiptReturnTo(
        "/",
        `?projectId=${projectId}&sourceId=${sourceId}&returnTo=https://evil.example`,
      ),
    ).toBe(`/?projectId=${projectId}&sourceId=${sourceId}`);
    expect(sourceReceiptReturnTo("/research", "?fixture=english-word")).toBe(
      "/research",
    );
  });
});

describe("source capture draft", () => {
  it("starts empty, marks zero, and keeps the range independent of display strings", () => {
    expect(emptyCaptureDraft).toEqual({ marks: {}, inText: "", outText: "" });
    const first = draftWithMark(emptyCaptureDraft, "in", 0);
    expect(first.marks).toEqual({ inMs: 0 });
    expect(draftWithMark(first, "out", 6125)).toEqual({
      marks: { inMs: 0, outMs: 6125 },
      inText: "0:00.0",
      outText: "0:06.125",
      selection: undefined,
    });
    expect(emptyCaptureDraft.marks).toEqual({});
  });
  it("preserves canonical transcript selection until a manual bound changes", () => {
    const selection = {
      selectionType: "transcript_range",
      trackId: projectId,
      transcriptVersion: 1,
      firstSegmentId: sourceId,
      lastSegmentId: sourceId,
      transcriptStartMs: 1000,
      transcriptEndMs: 2000,
      exportStartMs: 1000,
      exportEndMs: 2000,
      text: "fixture",
      timingPrecision: "cue",
    } as const;
    const draft = draftFromSelection(selection);
    expect(draft.selection).toBe(selection);
    expect(draftWithMark(draft, "out", 2000).selection).toBe(selection);
    expect(draftWithMark(draft, "out", 1900).selection).toBeUndefined();
    expect(draft.selection).toBe(selection);
    const started = draftFromMoment({ id: "moment", timecodeMs: 1000 }, 5000);
    expect(started).toEqual({
      marks: { inMs: 1000 },
      inText: "0:01.0",
      outText: "",
      momentId: "moment",
    });
    expect(draftWithMark(started!, "out", 2500).momentId).toBe("moment");
    expect(draftWithMark(started!, "in", 1001).momentId).toBeUndefined();
    expect(
      draftFromMoment({ id: "moment", timecodeMs: 1001 }, 5000)?.marks.inMs,
    ).toBe(1001);
  });
  it("refuses invalid or unknown duration moment starts", () => {
    for (const ms of [-1, 0.5, 5000, 5001, NaN])
      expect(
        draftFromMoment({ id: "m", timecodeMs: ms }, 5000),
      ).toBeUndefined();
    expect(
      draftFromMoment({ id: "m", timecodeMs: 0 }, undefined),
    ).toBeUndefined();
    expect(draftFromMoment({ id: "m", timecodeMs: 0 }, 5000)?.marks).toEqual({
      inMs: 0,
    });
  });
});

describe("refreshed YouTube details", () => {
  const original = {
    sourceId,
    title: "Video",
    url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
    reason: null,
    moments: [],
  };
  it("allows new saved moments without changing provider identity", () => {
    const initial = verifyVideoDetails(original, sourceId);
    const next = {
      ...original,
      moments: [
        {
          id: projectId,
          timecodeMs: 1000,
          note: "New moment",
          authorId: "bob",
          authorName: "Bob",
          createdAt: "2026-12-15T00:00:00.000Z",
        },
      ],
    };
    expect(verifyVideoDetails(next, sourceId, initial.videoId)).toEqual({
      details: next,
      videoId: initial.videoId,
    });
  });
  it("refuses a different source or video identity", () => {
    expect(() => verifyVideoDetails(original, projectId)).toThrow();
    expect(() =>
      verifyVideoDetails(
        { ...original, url: "https://www.youtube.com/watch?v=abcdefghijk" },
        sourceId,
        "dQw4w9WgXcQ",
      ),
    ).toThrow();
  });
});

it("renders independent Why notes with author attribution while retaining the shared historical reason", () => {
  const base = {
    sourceId,
    url: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    title: "Synthetic video",
    reason: {
      text: "Historical shared reason",
      updatedBy: projectId,
      updatedByName: "Original researcher",
      updatedAt: "2026-12-01T00:00:00.000Z",
    },
    moments: [],
  };
  const legacy = renderToStaticMarkup(
    createElement(YouTubeSourceReasons, {
      details: YouTubeSourceDetailsSchema.parse(base),
    }),
  );
  expect(legacy).toContain("Historical shared reason");
  expect(legacy).toContain("Original researcher");
  expect(legacy).not.toContain("Contributor Why notes");
  const details = YouTubeSourceDetailsSchema.parse({
    ...base,
    contributorReasons: [
      {
        text: "First Why",
        authorId: projectId,
        authorName: "Alice",
        version: 1,
        updatedAt: base.reason.updatedAt,
      },
      {
        text: "Second Why",
        authorId: sourceId,
        authorName: "Bob",
        version: 2,
        updatedAt: base.reason.updatedAt,
      },
    ],
  });
  const rendered = renderToStaticMarkup(
    createElement(YouTubeSourceReasons, { details }),
  );
  expect(rendered).toContain("Historical shared reason");
  expect(rendered).toMatch(/First Why<\/p><p[^>]*>Alice/);
  expect(rendered).toMatch(/Second Why<\/p><p[^>]*>Bob/);
  expect(
    rendered.match(/data-testid="youtube-contributor-reason"/g),
  ).toHaveLength(2);
});

describe("deferred source seek", () => {
  it("cues every moment but reveals only ordinary clicks with a ready column", () => {
    const seek = vi.fn();
    const reveal = vi.fn();
    cueSourceMoment(1200000, "moment", seek, undefined);
    expect(seek).toHaveBeenCalledExactlyOnceWith(1200000);
    expect(reveal).not.toHaveBeenCalled();
    cueSourceMoment(1200000, "moment", seek, reveal);
    cueSourceMoment(1200000, "moment", seek, reveal);
    cueSourceMoment(6000, "start", seek, reveal);
    expect(seek.mock.calls).toEqual([[1200000], [1200000], [1200000], [6000]]);
    expect(reveal.mock.calls).toEqual([[1200000], [1200000]]);
    expect(seek.mock.invocationCallOrder[1]).toBeLessThan(
      reveal.mock.invocationCallOrder[0]!,
    );
  });

  it("plays a deferred transcript word only once its seek is accepted; moment cues stay paused", () => {
    const seek = vi.fn<(ms: number) => boolean>().mockReturnValue(false);
    const play = vi.fn();
    expect(applyPendingSourceSeek({ ms: 14600, play: true }, seek, play)).toBe(
      false,
    );
    expect(play).not.toHaveBeenCalled();
    seek.mockReturnValue(true);
    expect(applyPendingSourceSeek({ ms: 14900, play: true }, seek, play)).toBe(
      true,
    );
    expect(seek).toHaveBeenLastCalledWith(14900);
    expect(play).toHaveBeenCalledTimes(1);
    expect(applyPendingSourceSeek({ ms: 36000, play: false }, seek, play)).toBe(
      true,
    );
    expect(play).toHaveBeenCalledTimes(1);
  });
});

it("restores only exact canonical transcript evidence, not a stale receipt", async () => {
  const { exactTargetSelection } = await import("./source-route.ts");
  const { deriveTranscriptSelection } =
    await import("@research-video/transcript");
  const transcript = {
    track: {
      id: projectId,
      videoId: "M7lc1UVf-VE",
      language: "en",
      kind: "english",
      source: "fixture",
      provider: "fixture",
      timingPrecision: "cue",
      schemaVersion: 1,
      contentSha256: "0".repeat(64),
      version: 1,
    },
    segments: [
      {
        id: sourceId,
        trackId: projectId,
        ordinal: 0,
        startMs: 1000,
        endMs: 2000,
        text: "fixture",
      },
    ],
    tokens: [],
  } as const;
  const normalized = {
    ...transcript,
    segments: [...transcript.segments],
    tokens: [],
  };
  const exact = deriveTranscriptSelection({
    transcript: normalized,
    anchor: { segmentId: sourceId },
    focus: { segmentId: sourceId },
  });
  expect(exactTargetSelection(exact, normalized)).toEqual(exact);
  expect(
    exactTargetSelection({ ...exact, transcriptVersion: 2 }, normalized),
  ).toBeUndefined();
  expect(
    exactTargetSelection({ ...exact, trackId: "other" }, normalized),
  ).toBeUndefined();
  expect(
    exactTargetSelection({ ...exact, text: "changed" }, normalized),
  ).toBeUndefined();
  expect(
    exactTargetSelection({ ...exact, firstTokenId: "bogus" }, normalized),
  ).toBeUndefined();
  expect(
    exactTargetSelection({ ...exact, timingPrecision: "word" }, normalized),
  ).toBeUndefined();
  const { targetReviewTrack } = await import("./video-transcript-records.ts");
  const target = {
    kind: "keyword",
    intentId: "keyword",
    projectId,
    sourceId,
    providerMediaId: "M7lc1UVf-VE",
    canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    seekMs: 1000,
    timingPrecision: "cue",
    trackId: normalized.track.id,
    aliasPhrase: "fixture",
    transcriptVersionId: projectId,
  } as const;
  const publication = {
    transcriptVersionId: projectId,
    preferredLanguage: "en",
    english: normalized,
    original: normalized,
  };
  expect(targetReviewTrack(publication, target)).toBe(normalized);
  const native = {
    ...normalized,
    track: {
      ...normalized.track,
      id: "native",
      kind: "original" as const,
      language: "ro",
    },
  };
  const english = {
    ...normalized,
    track: { ...normalized.track, sourceTrackId: native.track.id },
  };
  const preferred = {
    ...normalized,
    track: {
      ...normalized.track,
      id: "preferred",
      kind: "translation" as const,
      language: "es",
      sourceTrackId: native.track.id,
    },
  };
  const multilingual = {
    ...publication,
    original: native,
    english,
    preferred,
    preferredLanguage: "es",
    preferredTranslationVersionId: sourceId,
  };
  const preferredTarget = { ...target, trackId: preferred.track.id };
  expect(targetReviewTrack(multilingual, preferredTarget)).toBe(preferred);
  expect(
    targetReviewTrack(multilingual, { ...target, trackId: native.track.id }),
  ).toBe(native);
  expect(targetReviewTrack(multilingual, target)).toBe(english);
  for (const bad of [
    { ...multilingual, original: undefined },
    { ...multilingual, preferredTranslationVersionId: undefined },
    {
      ...multilingual,
      original: {
        ...native,
        track: { ...native.track, videoId: "abcdefghijk" },
      },
    },
    {
      ...multilingual,
      original: {
        ...native,
        track: { ...native.track, sourceTrackId: "other" },
      },
    },
    {
      ...multilingual,
      original: { ...native, track: { ...native.track, version: 2 } },
    },
    {
      ...multilingual,
      original: {
        ...native,
        track: { ...native.track, kind: "english" as const },
      },
    },
    {
      ...multilingual,
      english: {
        ...english,
        track: { ...english.track, sourceTrackId: "other" },
      },
    },
    {
      ...multilingual,
      english: { ...english, track: { ...english.track, language: "fr" } },
    },
    {
      ...multilingual,
      english: {
        ...english,
        track: { ...english.track, kind: "original" as const },
      },
    },
    {
      ...multilingual,
      preferred: {
        ...preferred,
        track: { ...preferred.track, kind: "original" as const },
      },
    },
    {
      ...multilingual,
      preferred: {
        ...preferred,
        track: { ...preferred.track, videoId: "abcdefghijk" },
      },
    },
    {
      ...multilingual,
      preferred: {
        ...preferred,
        track: { ...preferred.track, sourceTrackId: "other" },
      },
    },
    {
      ...multilingual,
      preferred: {
        ...preferred,
        track: { ...preferred.track, language: "fr" },
      },
    },
  ]) {
    expect(targetReviewTrack(bad, preferredTarget)).toBeUndefined();
  }
  expect(
    targetReviewTrack(
      { ...publication, transcriptVersionId: sourceId },
      target,
    ),
  ).toBeUndefined();
  expect(
    targetReviewTrack(publication, { ...target, trackId: sourceId }),
  ).toBeUndefined();
  expect(
    targetReviewTrack(publication, {
      ...target,
      providerMediaId: "abcdefghijk",
    }),
  ).toBeUndefined();
});

describe("early admitted playback", () => {
  it("uses the same video identity before and after verified detail hydration", () => {
    const videoId = "dQw4w9WgXcQ";
    expect(currentPlaybackVideoId(true, false, videoId, undefined)).toBe(
      videoId,
    );
    expect(currentPlaybackVideoId(true, false, videoId, videoId)).toBe(videoId);
    expect(currentPlaybackVideoId(true, false, undefined, videoId)).toBe(
      videoId,
    );
    expect(
      currentPlaybackVideoId(true, false, undefined, undefined),
    ).toBeUndefined();
    expect(
      currentPlaybackVideoId(true, false, videoId, "M7lc1UVf-VE"),
    ).toBeUndefined();
    expect(
      currentPlaybackVideoId(true, true, videoId, videoId),
    ).toBeUndefined();
    expect(
      currentPlaybackVideoId(false, false, videoId, videoId),
    ).toBeUndefined();
  });
});

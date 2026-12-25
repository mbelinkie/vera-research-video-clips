import { describe, expect, it, vi } from "vitest";
import { deriveTranscriptSelection } from "@research-video/transcript";
import type {
  NormalizedTranscript,
  PublishedClipEvidenceTracks,
} from "@research-video/contracts";
import type { CaptureSaveInput } from "./capture-frame-save.ts";
import { captureClipboardText, copyCapture } from "./capture-frame-copy.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";
const trackId = "44444444-4444-4444-8444-444444444444";
const segmentId = "55555555-5555-4555-8555-555555555555";
const videoId = "Rf7pT2vNc8E";
const transcript: NormalizedTranscript = {
  track: {
    id: trackId,
    videoId,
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
      id: segmentId,
      trackId,
      ordinal: 0,
      startMs: 0,
      endMs: 2123,
      text: "Real words\nSecond line",
    },
  ],
  tokens: [],
};
const selection = deriveTranscriptSelection({
  transcript,
  anchor: { segmentId },
  focus: { segmentId },
});
const input: CaptureSaveInput = {
  canWrite: false,
  projectId,
  sourceId,
  userId,
  providerMediaId: videoId,
  details: {
    sourceId,
    url: "https://youtu.be/" + videoId,
    title: "Actual source title",
  },
  transcript,
  marks: { inMs: 0, outMs: 2123 },
  durationMs: 5000,
  inText: "0:00.0",
  outText: "0:02.123",
  selection,
  speech: undefined,
  attach: false,
  attestation: undefined,
  description: "Context",
  topics: "",
};
const manual = { ...input, selection: undefined };
const citation =
  "Actual source title. YouTube, https://www.youtube.com/watch?v=" +
  videoId +
  "&t=0";

describe("capture copy", () => {
  it("copies verified displayed words with exact times and actual citation, even read-only", () => {
    expect(captureClipboardText(input)).toBe(
      `“Real words\nSecond line”\n0:00.0 – 0:02.123\n${citation}`,
    );
  });
  it("refuses stale selection or source, invalid range and missing citation", () => {
    for (const override of [
      { selection: { ...selection, text: "invented" } },
      {
        transcript: {
          ...transcript,
          track: { ...transcript.track, version: 2 },
        },
      },
      { transcript: undefined },
      { details: undefined },
      { details: { ...input.details!, title: " " } },
      { details: { ...input.details!, sourceId: projectId } },
      { providerMediaId: "abcdefghijk" },
      { outText: "0:02.0" },
      { marks: { inMs: 0, outMs: 5001 } },
    ])
      expect(() => captureClipboardText({ ...input, ...override })).toThrow();
  });
  it("copies words picked on the published track that is not preferred, either way (#829)", () => {
    const koreanId = "66666666-6666-4666-8666-666666666666";
    const koreanSegmentId = "77777777-7777-4777-8777-777777777777";
    const korean: NormalizedTranscript = {
      track: {
        ...transcript.track,
        id: koreanId,
        kind: "original",
        language: "ko",
      },
      segments: [
        {
          ...transcript.segments[0]!,
          id: koreanSegmentId,
          trackId: koreanId,
          text: "안녕하세요 여러분",
        },
      ],
      tokens: [],
    };
    const english: NormalizedTranscript = {
      ...transcript,
      track: { ...transcript.track, sourceTrackId: koreanId },
    };
    const published: PublishedClipEvidenceTracks = {
      transcriptVersionId: projectId,
      preferredLanguage: "ko",
      original: korean,
      english,
    };
    const koreanSelection = deriveTranscriptSelection({
      transcript: korean,
      anchor: { segmentId: koreanSegmentId },
      focus: { segmentId: koreanSegmentId },
    });
    const directions = [
      {
        preferredLanguage: "ko",
        preferred: korean,
        picked: selection,
        words: "Real words\nSecond line",
      },
      {
        preferredLanguage: "en",
        preferred: english,
        picked: koreanSelection,
        words: "안녕하세요 여러분",
      },
    ];
    for (const { preferredLanguage, preferred, picked, words } of directions) {
      const other = {
        ...input,
        transcript: preferred,
        published: { ...published, preferredLanguage },
        selection: picked,
      };
      expect(captureClipboardText(other)).toBe(
        `“${words}”\n0:00.0 – 0:02.123\n${citation}`,
      );
      for (const stale of [
        { ...picked, transcriptVersion: picked.transcriptVersion + 1 },
        { ...picked, trackId: sourceId },
        { ...picked, text: "invented" },
      ])
        expect(() =>
          captureClipboardText({ ...other, selection: stale }),
        ).toThrow(
          "The transcript selection changed. Select the passage again.",
        );
    }
  });
  it("only quotes attached verified manual speech; labels unverified context honestly", () => {
    expect(
      captureClipboardText({ ...manual, speech: "speech", attach: true }),
    ).toContain("“Real words\nSecond line”");
    expect(
      captureClipboardText({
        ...manual,
        speech: "transcript_unavailable",
        description: "wide shot",
      }),
    ).toContain("[Transcript unavailable] wide shot");
    expect(() =>
      captureClipboardText({ ...manual, description: "wide shot" }),
    ).toThrow(/speech status/i);
    expect(() =>
      captureClipboardText({
        ...manual,
        speech: "speech",
        attach: true,
        transcript: undefined,
      }),
    ).toThrow();
    expect(() =>
      captureClipboardText({ ...manual, speech: "no_speech" }),
    ).toThrow(/attest/i);
  });
  it("copies the current no-speech description only with a matching attestation", () => {
    const silent: CaptureSaveInput = {
      ...manual,
      speech: "no_speech",
      transcript: undefined,
      description: "Current wide shot",
      attestation: {
        schemaVersion: 1,
        actor: { id: userId, handle: "fixture", displayName: "Fixture" },
        attestedAt: "2026-01-01T00:00:00.000Z",
      },
    };
    expect(captureClipboardText(silent)).toBe(
      `[No speech] Current wide shot\n0:00.0 – 0:02.123\n${citation}`,
    );
    expect(() =>
      captureClipboardText({ ...silent, description: " " }),
    ).toThrow();
    expect(() =>
      captureClipboardText({ ...silent, userId: projectId }),
    ).toThrow();
  });
  it("reports clipboard failure and never writes on invalid input", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    expect(await copyCapture(input, { writeText })).toEqual({
      error: false,
      text: "Copied with citation.",
    });
    expect(writeText).toHaveBeenCalledWith(captureClipboardText(input));
    writeText.mockClear();
    expect(
      (await copyCapture({ ...input, outText: "" }, { writeText })).error,
    ).toBe(true);
    expect(writeText).not.toHaveBeenCalled();
    expect((await copyCapture(input, undefined)).error).toBe(true);
    writeText.mockRejectedValueOnce(new Error("Denied"));
    expect((await copyCapture(input, { writeText })).error).toBe(true);
    expect(
      (
        await copyCapture(input, {
          writeText: () => {
            throw new Error("Denied");
          },
        })
      ).error,
    ).toBe(true);
  });
});

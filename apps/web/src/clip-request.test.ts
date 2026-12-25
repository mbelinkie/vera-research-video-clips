import { describe, expect, it } from "vitest";
import {
  CreateHostedClipCandidateRequestSchema,
  type PublishedClipEvidenceTracks,
} from "@research-video/contracts";
import {
  deriveTranscriptSelection,
  normalizeTranscriptFixture,
} from "@research-video/transcript";
import fixture from "../../../tests/fixtures/transcripts/romanian-multilingual.json" with { type: "json" };
import englishFixture from "../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import {
  buildHostedPublishedEvidence,
  hostedLoggingTracks,
} from "./clip-request.ts";

const original = normalizeTranscriptFixture(fixture.original);
const english = normalizeTranscriptFixture(fixture.english);
const preferred = normalizeTranscriptFixture(fixture.spanish);
const base: PublishedClipEvidenceTracks = {
  transcriptVersionId: "019fbb95-cd76-7920-93fa-e23ba755e599",
  preferredLanguage: "en",
  original,
  english,
};
const spanish: PublishedClipEvidenceTracks = {
  ...base,
  preferredLanguage: "es-MX",
  preferred,
  preferredTranslationVersionId: "019fbb95-cd76-7920-93fa-e23ba755e598",
};
const select = (transcript: typeof original) =>
  deriveTranscriptSelection({
    transcript,
    anchor: { segmentId: transcript.segments[0]!.id },
    focus: { segmentId: transcript.segments[1]!.id },
  });
describe("hosted published language evidence", () => {
  it("logs translated English with the linked native text", () => {
    const selection = select(english);
    expect(hostedLoggingTracks(base)?.display).toEqual(english);
    const languageEvidence = buildHostedPublishedEvidence(base, selection);
    expect(languageEvidence).toMatchObject({
      schemaVersion: 2,
      native: {
        trackId: original.track.id,
        language: "ro",
        text: original.segments.map((s) => s.text).join(" "),
      },
      english: {
        trackId: english.track.id,
        sourceTrackId: original.track.id,
        text: english.segments.map((s) => s.text).join(" "),
      },
    });
    expect(languageEvidence).not.toHaveProperty("preferred");
    expect(
      CreateHostedClipCandidateRequestSchema.safeParse({
        clip: {
          idempotencyKey: "fixture:translated",
          video: {
            youtubeVideoId: english.track.videoId,
            canonicalUrl: `https://www.youtube.com/watch?v=${english.track.videoId}`,
            title: "Fixture",
            sourceLanguage: "ro",
          },
          selection,
          languageEvidence,
          notes: "",
          tags: [],
        },
        transcriptVersionId: base.transcriptVersionId,
      }).success,
    ).toBe(true);
  });
  it("shows native or preferred tracks based on primary language and keeps all evidence roles", () => {
    const native = { ...base, preferredLanguage: "ro-RO" };
    expect(hostedLoggingTracks(native)?.display).toEqual(original);
    expect(
      buildHostedPublishedEvidence(native, select(original)),
    ).not.toHaveProperty("preferred");
    expect(hostedLoggingTracks(spanish)?.display).toEqual(preferred);
    expect(
      buildHostedPublishedEvidence(spanish, select(preferred)),
    ).toMatchObject({
      native: { trackId: original.track.id },
      english: { trackId: english.track.id },
      preferred: {
        trackId: preferred.track.id,
        sourceTrackId: original.track.id,
        text: preferred.segments.map((s) => s.text).join(" "),
      },
    });
    expect(buildHostedPublishedEvidence(spanish, select(english))).toEqual(
      buildHostedPublishedEvidence(spanish, select(preferred)),
    );
    expect(buildHostedPublishedEvidence(spanish, select(original))).toEqual(
      buildHostedPublishedEvidence(spanish, select(preferred)),
    );
  });
  it.each(["ro-RO", "en"])(
    "logs the same published bilingual evidence from both tracks with %s preferred",
    (preferredLanguage) => {
      const tracks = { ...base, preferredLanguage };
      const nativeSelection = select(original);
      const englishSelection = select(english);
      expect(englishSelection.transcriptStartMs).toBe(
        nativeSelection.transcriptStartMs,
      );
      expect(englishSelection.transcriptEndMs).toBe(
        nativeSelection.transcriptEndMs,
      );
      const fromEnglish = buildHostedPublishedEvidence(
        tracks,
        englishSelection,
      );
      expect(fromEnglish).toMatchObject({
        native: { trackId: original.track.id },
        english: { trackId: english.track.id },
      });
      expect(buildHostedPublishedEvidence(tracks, nativeSelection)).toEqual(
        fromEnglish,
      );
      expect(
        buildHostedPublishedEvidence(tracks, {
          ...englishSelection,
          trackId: preferred.track.id,
        }),
      ).toBeUndefined();
      expect(
        buildHostedPublishedEvidence(tracks, {
          ...nativeSelection,
          transcriptVersion: nativeSelection.transcriptVersion + 1,
        }),
      ).toBeUndefined();
    },
  );
  it("fails closed on missing tracks, mismatched identities, or stale selection", () => {
    const { original: _original, ...missingNative } = base;
    expect(hostedLoggingTracks(missingNative)).toBeUndefined();
    expect(
      hostedLoggingTracks({ ...base, preferredLanguage: "es" }),
    ).toBeUndefined();
    expect(
      buildHostedPublishedEvidence(
        { ...base, preferredLanguage: "es" },
        select(english),
      ),
    ).toBeUndefined();
    expect(
      hostedLoggingTracks({
        ...spanish,
        preferred: {
          ...preferred,
          track: { ...preferred.track, sourceTrackId: english.track.id },
        },
      }),
    ).toBeUndefined();
    expect(
      buildHostedPublishedEvidence(base, {
        ...select(english),
        transcriptVersion: 2,
      }),
    ).toBeUndefined();
    expect(
      buildHostedPublishedEvidence(base, {
        ...select(english),
        transcriptStartMs: 5000,
        transcriptEndMs: 6000,
      }),
    ).toBeUndefined();
  });
  it("refuses a valid selection if the native track has no time overlap", () => {
    const distantOriginal = {
      ...original,
      segments: original.segments.map((segment) => ({
        ...segment,
        startMs: segment.startMs + 10000,
        endMs: segment.endMs + 10000,
      })),
    };
    expect(
      buildHostedPublishedEvidence(
        { ...base, original: distantOriginal },
        select(english),
      ),
    ).toBeUndefined();
  });
  it("preserves English-native selection including cue selection on a word track", () => {
    const track = normalizeTranscriptFixture(englishFixture);
    const tracks = { ...base, original: track, english: track };
    const evidence = buildHostedPublishedEvidence(tracks, select(track));
    expect(evidence).toMatchObject({
      native: { trackId: track.track.id },
      english: { trackId: track.track.id },
    });
    expect(evidence).not.toHaveProperty("preferred");
  });
});

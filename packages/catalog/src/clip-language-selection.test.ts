import { describe, expect, it } from "vitest";
import type { PublishedClipEvidenceTracks } from "@research-video/contracts";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
  normalizeTranscriptFixture,
} from "@research-video/transcript";
import fixture from "../../../tests/fixtures/transcripts/romanian-multilingual.json" with { type: "json" };
import englishFixture from "../../../tests/fixtures/transcripts/english-word.json" with { type: "json" };
import {
  quotedEnglish,
  selectPublishedSelectionTrack,
} from "./clip-language-selection.ts";

const original = normalizeTranscriptFixture(fixture.original);
const english = normalizeTranscriptFixture(fixture.english);
const preferred = normalizeTranscriptFixture(fixture.spanish);
const base: PublishedClipEvidenceTracks = {
  transcriptVersionId: "019fbb95-cd76-7920-93fa-e23ba755e599",
  preferredLanguage: "ro",
  original,
  english,
};
const select = (track: typeof original) =>
  deriveTranscriptSelection({
    transcript: track,
    anchor: { segmentId: track.segments[0]!.id },
    focus: { segmentId: track.segments[0]!.id },
  });

describe("published clip selection integrity", () => {
  it("resolves either current track without changing preference", () => {
    for (const preferredLanguage of ["ro", "en"]) {
      const tracks = { ...base, preferredLanguage };
      expect(selectPublishedSelectionTrack(tracks, select(original))).toBe(
        original,
      );
      expect(selectPublishedSelectionTrack(tracks, select(english))).toBe(
        english,
      );
    }
  });

  it("rejects an unavailable required track, unknown identity and stale version", () => {
    const selection = select(english);
    expect(
      selectPublishedSelectionTrack(
        { ...base, preferredLanguage: "es" },
        selection,
      ),
    ).toBeUndefined();
    expect(
      selectPublishedSelectionTrack(base, {
        ...selection,
        trackId: preferred.track.id,
      }),
    ).toBeUndefined();
    expect(
      selectPublishedSelectionTrack(base, {
        ...selection,
        transcriptVersion: selection.transcriptVersion + 1,
      }),
    ).toBeUndefined();
    const { original: _original, ...missingOriginal } = base;
    expect(
      selectPublishedSelectionTrack(missingOriginal, selection),
    ).toBeUndefined();
    expect(
      selectPublishedSelectionTrack(
        { ...base, preferredLanguage: "es", preferred },
        select(preferred),
      ),
    ).toBe(preferred);
  });

  it("uses the canonical English evidence for bilingual quotes and exact text for native English", () => {
    const selected = select(english);
    const evidence = buildClipLanguageEvidence({
      original,
      english,
      startMs: selected.transcriptStartMs,
      endMs: selected.transcriptEndMs,
    });
    expect(
      quotedEnglish({ ...selected, text: "partial English quote" }, evidence),
    ).toBe(evidence.english.text);
    expect(quotedEnglish(select(original), evidence)).toBe(
      evidence.english.text,
    );
    const native = normalizeTranscriptFixture(englishFixture);
    const nativeSelection = select(native);
    const nativeEvidence = buildClipLanguageEvidence({
      original: native,
      english: native,
      startMs: nativeSelection.transcriptStartMs,
      endMs: nativeSelection.transcriptEndMs,
    });
    expect(
      quotedEnglish(
        { ...nativeSelection, text: "precise English quote" },
        nativeEvidence,
      ),
    ).toBe("precise English quote");
    expect(quotedEnglish(nativeSelection, undefined)).toBeNull();
  });
});

import {
  languagesEquivalent,
  type ClipLanguageEvidenceV2,
  type ClipSelection,
  type NormalizedTranscript,
  type PublishedClipEvidenceTracks,
  type TranscriptSelection,
} from "@research-video/contracts";

/**
 * The track a user reads: native when it is their language, English when they
 * prefer English, otherwise the published translation. The required preferred
 * evidence still has to be available when selecting another published track.
 */
function selectDisplayTrack(
  tracks: PublishedClipEvidenceTracks,
): NormalizedTranscript | undefined {
  const original = tracks.original;
  if (!original) return undefined;
  return languagesEquivalent(tracks.preferredLanguage, original.track.language)
    ? original
    : languagesEquivalent(tracks.preferredLanguage, "en")
      ? tracks.english
      : tracks.preferred;
}

/** Resolve the actual selection against the verified publication, not the
 * user's default reading track. Keep the required preferred evidence rule. */
export function selectPublishedSelectionTrack(
  tracks: PublishedClipEvidenceTracks,
  selection: TranscriptSelection,
): NormalizedTranscript | undefined {
  const display = selectDisplayTrack(tracks);
  if (!display) return undefined;
  return [tracks.original, tracks.english, display].find(
    (track) =>
      track?.track.id === selection.trackId &&
      track.track.version === selection.transcriptVersion,
  );
}

/** Native English clips keep the precise words picked. Bilingual clips use the
 * canonical time-linked English text regardless of which track was selected. */
export function quotedEnglish(
  selection: ClipSelection,
  evidence: ClipLanguageEvidenceV2 | undefined,
): string | null {
  if (!evidence) return null;
  return evidence.native.trackId === evidence.english.trackId &&
    selection.selectionType !== "player_time_range" &&
    selection.trackId === evidence.english.trackId
    ? selection.text
    : evidence.english.text;
}

import {
  languagesEquivalent,
  type ClipSelection,
  type NormalizedTranscript,
  type PublishedClipEvidenceTracks,
  type TranscriptSelection,
} from "@research-video/contracts";
import {
  buildClipLanguageEvidence,
  deriveTranscriptSelection,
} from "@research-video/transcript";

/** The transcript evidence a clip selection carries, if any. */
export function transcriptEvidenceSelection(
  selection: ClipSelection | undefined,
): TranscriptSelection | undefined {
  if (!selection) return undefined;
  return selection.selectionType === "player_time_range"
    ? selection.transcriptAttachment
    : selection;
}

/**
 * Legacy local and explicit fixture paths have only the English track.
 * They can log exact evidence only for an English-native video.
 */
export function hostedNativeEnglishTrack(
  transcript: NormalizedTranscript | undefined,
): NormalizedTranscript | undefined {
  if (
    !transcript ||
    transcript.track.sourceTrackId ||
    !languagesEquivalent(transcript.track.language, "en")
  )
    return undefined;
  return transcript;
}

export function hostedClipLanguageEvidence(
  transcript: NormalizedTranscript,
  evidence: TranscriptSelection,
) {
  return buildClipLanguageEvidence({
    original: transcript,
    english: transcript,
    startMs: evidence.transcriptStartMs,
    endMs: evidence.transcriptEndMs,
  });
}

/** Resolve the display and logging roles from one verified publication snapshot. */
export function hostedLoggingTracks(tracks: PublishedClipEvidenceTracks) {
  const { original, english, preferred, preferredLanguage } = tracks;
  if (
    !original ||
    english.track.kind !== "english" ||
    !languagesEquivalent(english.track.language, "en") ||
    original.track.sourceTrackId ||
    original.track.videoId !== english.track.videoId ||
    original.track.version !== english.track.version ||
    (original.track.id === english.track.id
      ? original.track.kind !== "english" || english.track.sourceTrackId
      : original.track.kind !== "original" ||
        english.track.sourceTrackId !== original.track.id)
  )
    return undefined;
  if (languagesEquivalent(preferredLanguage, original.track.language))
    return { original, english, display: original, preferred: undefined };
  if (languagesEquivalent(preferredLanguage, "en"))
    return { original, english, display: english, preferred: undefined };
  if (
    !preferred ||
    !tracks.preferredTranslationVersionId ||
    preferred.track.kind !== "translation" ||
    preferred.track.videoId !== original.track.videoId ||
    preferred.track.sourceTrackId !== original.track.id ||
    !languagesEquivalent(preferred.track.language, preferredLanguage)
  )
    return undefined;
  return { original, english, display: preferred, preferred };
}

/** Match a selection to one of the verified publication's usable tracks.
 * The preferred display remains the default; all required roles must exist. */
export function hostedSelectionTrack(
  resolved: ReturnType<typeof hostedLoggingTracks>,
  selection: Pick<TranscriptSelection, "trackId" | "transcriptVersion">,
): NormalizedTranscript | undefined {
  return resolved
    ? [resolved.original, resolved.english, resolved.display].find(
        (track) =>
          track.track.id === selection.trackId &&
          track.track.version === selection.transcriptVersion,
      )
    : undefined;
}

export function buildHostedPublishedEvidence(
  tracks: PublishedClipEvidenceTracks,
  selection: TranscriptSelection,
) {
  const resolved = hostedLoggingTracks(tracks);
  const selected = hostedSelectionTrack(resolved, selection);
  if (!resolved || !selected) return undefined;
  try {
    const canonical = deriveTranscriptSelection({
      transcript: selected,
      anchor: {
        segmentId: selection.firstSegmentId,
        ...(selection.firstTokenId ? { tokenId: selection.firstTokenId } : {}),
      },
      focus: {
        segmentId: selection.lastSegmentId,
        ...(selection.lastTokenId ? { tokenId: selection.lastTokenId } : {}),
      },
    });
    if (
      canonical.timingPrecision !== selection.timingPrecision ||
      canonical.transcriptStartMs !== selection.transcriptStartMs ||
      canonical.transcriptEndMs !== selection.transcriptEndMs ||
      canonical.text !== selection.text
    )
      return undefined;
    return buildClipLanguageEvidence({
      original: resolved.original,
      english: resolved.english,
      ...(resolved.preferred ? { preferred: resolved.preferred } : {}),
      startMs: selection.transcriptStartMs,
      endMs: selection.transcriptEndMs,
    });
  } catch {
    return undefined;
  }
}

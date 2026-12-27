/**
 * Word times are measured after the captions are published (#716), so the
 * transcript on screen is replaced by a version with the same words and better
 * times. That is not a changed transcript: what the researcher selected, wrote
 * and opened stays valid. Anything else that changes the publication is not.
 */
import type {
  NormalizedTranscript,
  PublishedClipEvidenceTracks,
  TranscriptSelection,
} from "@research-video/contracts";
import { deriveTranscriptSelection } from "@research-video/transcript";

import { formatCaptureTime } from "./lifted/capture-frame-values.ts";
import type { CaptureDraft } from "./youtube-source-view.tsx";

export function isWordTimingUpgrade(
  before: PublishedClipEvidenceTracks | undefined,
  after: PublishedClipEvidenceTracks | undefined,
): boolean {
  if (!before || !after) return false;
  const from = before.english;
  const to = after.english;
  return (
    before.preferredLanguage === after.preferredLanguage &&
    // A translation keeps its own words and evidence.
    !before.preferredTranslationVersionId &&
    !after.preferredTranslationVersionId &&
    !from.track.sourceTrackId &&
    !to.track.sourceTrackId &&
    from.track.videoId === to.track.videoId &&
    from.track.kind === to.track.kind &&
    from.track.language === to.track.language &&
    !from.track.alignment &&
    to.track.alignment?.sourceContentSha256 === from.track.contentSha256 &&
    from.segments.length === to.segments.length &&
    from.segments.every((segment, i) => {
      const next = to.segments[i]!;
      return (
        segment.id === next.id &&
        segment.text === next.text &&
        segment.startMs === next.startMs &&
        segment.endMs === next.endMs
      );
    }) &&
    from.tokens.length === to.tokens.length &&
    from.tokens.every((token, i) => {
      const next = to.tokens[i]!;
      return (
        token.id === next.id &&
        token.segmentId === next.segmentId &&
        token.text === next.text
      );
    })
  );
}

type ExpirySelectionEvidence = Readonly<{
  publication: string;
  selection: TranscriptSelection;
  timingPublication?: PublishedClipEvidenceTracks;
}>;

function sameTrack(left: NormalizedTranscript, right: NormalizedTranscript) {
  return (
    left.track.id === right.track.id &&
    left.track.version === right.track.version &&
    left.track.contentSha256 === right.track.contentSha256 &&
    left.track.videoId === right.track.videoId
  );
}

/** Retain only a verified, unaligned English publication eligible for promotion. */
export function expiryTimingSnapshot(
  transcript: NormalizedTranscript,
  published: PublishedClipEvidenceTracks,
  selection: TranscriptSelection,
): PublishedClipEvidenceTracks | undefined {
  if (
    published.preferredTranslationVersionId ||
    published.english.track.sourceTrackId ||
    published.english.track.alignment ||
    !sameTrack(transcript, published.english) ||
    selection.trackId !== transcript.track.id ||
    selection.transcriptVersion !== transcript.track.version
  )
    return undefined;
  return published;
}

/** After scope authorization, derive a candidate from current canonical evidence.
 * Even exact candidates must still pass captureSaveCommand in the view.
 */
export function recoverExpirySelection(
  prior: ExpirySelectionEvidence,
  currentIdentity: string,
  currentTranscript: NormalizedTranscript,
  currentPublication: PublishedClipEvidenceTracks,
): TranscriptSelection | undefined {
  if (prior.publication === currentIdentity) return prior.selection;
  const before = prior.timingPublication;
  const selection = prior.selection;
  if (
    !before ||
    selection.trackId !== before.english.track.id ||
    selection.transcriptVersion !== before.english.track.version ||
    !sameTrack(currentTranscript, currentPublication.english) ||
    !isWordTimingUpgrade(before, currentPublication)
  )
    return undefined;

  // The canonical selection sorts by ordinal, not array position. A repeated
  // phrase must not disguise a reordered word or cue.
  if (
    !before.english.segments.every(
      (segment, i) =>
        segment.ordinal === currentPublication.english.segments[i]!.ordinal,
    ) ||
    !before.english.tokens.every(
      (token, i) =>
        token.ordinal === currentPublication.english.tokens[i]!.ordinal,
    )
  )
    return undefined;
  try {
    const next = deriveTranscriptSelection({
      transcript: currentTranscript,
      anchor: {
        segmentId: selection.firstSegmentId,
        ...(selection.firstTokenId ? { tokenId: selection.firstTokenId } : {}),
      },
      focus: {
        segmentId: selection.lastSegmentId,
        ...(selection.lastTokenId ? { tokenId: selection.lastTokenId } : {}),
      },
    });
    return next.text === selection.text &&
      next.firstSegmentId === selection.firstSegmentId &&
      next.lastSegmentId === selection.lastSegmentId &&
      next.firstTokenId === selection.firstTokenId &&
      next.lastTokenId === selection.lastTokenId
      ? next
      : undefined;
  } catch {
    return undefined;
  }
}

/** The same passage on the timed transcript. A manual range is left alone. */
export function draftWithWordTiming(
  draft: CaptureDraft,
  transcript: NormalizedTranscript,
): CaptureDraft {
  const { selection } = draft;
  if (!selection) return draft;
  const next = deriveTranscriptSelection({
    transcript,
    anchor: {
      segmentId: selection.firstSegmentId,
      ...(selection.firstTokenId ? { tokenId: selection.firstTokenId } : {}),
    },
    focus: {
      segmentId: selection.lastSegmentId,
      ...(selection.lastTokenId ? { tokenId: selection.lastTokenId } : {}),
    },
  });
  // Text that differs from its mark is a time still being typed.
  const text = (current: string, mark: number | undefined, ms: number) =>
    mark !== undefined && current === formatCaptureTime(mark)
      ? formatCaptureTime(ms)
      : current;
  return {
    ...draft,
    selection: next,
    marks: { inMs: next.transcriptStartMs, outMs: next.transcriptEndMs },
    inText: text(draft.inText, draft.marks.inMs, next.transcriptStartMs),
    outText: text(draft.outText, draft.marks.outMs, next.transcriptEndMs),
  };
}

/**
 * Word times are measured after the captions are published (#716), so the
 * transcript on screen is replaced by a version with the same words and better
 * times. That is not a changed transcript: what the researcher selected, wrote
 * and opened stays valid. Anything else that changes the publication is not.
 */
import type {
  NormalizedTranscript,
  PublishedClipEvidenceTracks,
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

/** The same passage on the timed transcript. A manual range is left alone. */
export function draftWithWordTiming(
  draft: CaptureDraft,
  transcript: NormalizedTranscript,
): CaptureDraft {
  const { selection } = draft;
  if (!selection) return draft;
  const measured = (tokenId: string | undefined) =>
    tokenId !== undefined &&
    transcript.tokens.find((token) => token.id === tokenId)?.alignmentStatus ===
      "acoustic";
  const words =
    measured(selection.firstTokenId) && measured(selection.lastTokenId);
  const next = deriveTranscriptSelection({
    transcript,
    anchor: {
      segmentId: selection.firstSegmentId,
      ...(words ? { tokenId: selection.firstTokenId! } : {}),
    },
    focus: {
      segmentId: selection.lastSegmentId,
      ...(words ? { tokenId: selection.lastTokenId! } : {}),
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

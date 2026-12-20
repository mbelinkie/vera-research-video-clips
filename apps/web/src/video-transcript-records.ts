/**
 * What the video source view's transcript column reads (RS-DF-13d, #256): the
 * project's verified publication (preferred display, or English for review), and the project's
 * keywords. Both are existing reads; a 404 means no transcript is published.
 */
import { useCallback } from "react";

import {
  ProjectKeywordCatalogSchema,
  PublishedClipEvidenceTracksSchema,
  languagesEquivalent,
  type PublishedClipEvidenceTracks,
} from "@research-video/contracts";

import type { DesktopPreferredEvidencePolicy } from "./capture-frame-save.ts";
import type { RebuiltSourceTarget } from "./source-route.ts";
import {
  transcriptEvidenceSelection,
  hostedLoggingTracks,
} from "./clip-request.ts";
import { useResearchRead } from "./research-catalog.tsx";
import {
  projectPath,
  readResearch,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import {
  transcriptText,
  type TranscriptLoad,
} from "./lifted/video-transcript-values.ts";

export function useVideoTranscript(
  request: ResearchRequest,
  projectId: string,
  providerMediaId: string | undefined,
  refresh: number,
): {
  load: TranscriptLoad;
  evidenceLoad: TranscriptLoad;
  keywords: readonly string[];
} {
  const loadTranscript = useCallback(
    async (signal: AbortSignal): Promise<TranscriptLoad> => {
      if (!providerMediaId) return { state: "unavailable" };
      try {
        const published = await readResearch(
          request,
          `${projectPath(projectId)}/transcripts/clip-evidence/${encodeURIComponent(providerMediaId)}`,
          PublishedClipEvidenceTracksSchema,
          { signal },
        );
        const transcript =
          hostedLoggingTracks(published)?.display ?? published.english;
        if (
          published.english.track.videoId !== providerMediaId ||
          published.english.track.kind !== "english" ||
          !languagesEquivalent(published.english.track.language, "en") ||
          transcript.track.videoId !== providerMediaId
        )
          throw new ResearchScopeError(
            "The published transcript is for another video.",
          );
        return {
          state: "ready",
          text: transcriptText(transcript),
          transcript,
          published,
        };
      } catch (error) {
        if (error instanceof ResearchRequestError && error.status === 404)
          return { state: "unavailable" };
        throw error;
      }
    },
    [projectId, request, providerMediaId],
  );
  const enabled = Boolean(providerMediaId);
  const transcript = useResearchRead(loadTranscript, enabled, refresh);
  // Keywords only add chips and bold words; without them the text still shows.
  const keywords = useProjectKeywords(request, projectId, enabled, refresh);
  const load: TranscriptLoad = transcript.data
    ? transcript.data
    : transcript.error
      ? { state: "error", message: transcript.error }
      : { state: "loading" };
  // Retained review text is useful after a transient failure, but it must
  // not authorize a fresh desktop save or a new exact evidence target.
  const evidenceLoad: TranscriptLoad = transcript.error
    ? { state: "error", message: transcript.error }
    : load;
  return { load, evidenceLoad, keywords };
}

/** A published English fallback is review text, not preferred evidence.
 * A 404 permits the existing manual/no-transcript case only when there is
 * no known unmet language requirement; transport/integrity errors do not. */
export function desktopPreferredEvidencePolicy(
  load: TranscriptLoad,
  language: string,
  sourceLanguage: string | undefined,
): DesktopPreferredEvidencePolicy {
  if (load.state === "ready") return { state: "required", language };
  if (load.state !== "unavailable") return { state: "checking" };
  return (
    sourceLanguage
      ? !languagesEquivalent(sourceLanguage, language)
      : !languagesEquivalent(language, "en")
  )
    ? { state: "required", language }
    : { state: "not_required" };
}

/** The project's enabled keyword labels, in the project's order. */
export function useProjectKeywords(
  request: ResearchRequest,
  projectId: string,
  enabled: boolean,
  refresh: number,
): readonly string[] {
  const loadKeywords = useCallback(
    async (signal: AbortSignal) =>
      (
        await readResearch(
          request,
          `${projectPath(projectId)}/keywords`,
          ProjectKeywordCatalogSchema,
          { signal },
        )
      ).keywords
        .filter((keyword) => keyword.enabled)
        .map((keyword) => keyword.label),
    [projectId, request],
  );
  return useResearchRead(loadKeywords, enabled, refresh).data ?? [];
}

/** Resolve review tracks from the same scoped publication, independently of
 * the preferred logging role. A missing or mismatched derivative is not evidence. */
export function targetReviewTrack(
  published: PublishedClipEvidenceTracks,
  target: RebuiltSourceTarget,
) {
  const { original, english, preferred } = published;
  const videoId = target.youtubeVideoId;
  const evidence =
    target.kind === "clip"
      ? transcriptEvidenceSelection(target.selection)
      : undefined;
  const trackId =
    target.kind === "keyword" ? target.trackId : evidence?.trackId;
  if (
    !trackId ||
    (target.kind === "keyword" &&
      target.transcriptVersionId !== published.transcriptVersionId) ||
    english.track.videoId !== videoId ||
    english.track.kind !== "english" ||
    !languagesEquivalent(english.track.language, "en")
  )
    return undefined;
  const native =
    original &&
    original.track.videoId === videoId &&
    !original.track.sourceTrackId &&
    original.track.version === english.track.version &&
    (original.track.id === english.track.id
      ? original.track.kind === "english" &&
        !english.track.sourceTrackId &&
        original.track.contentSha256 === english.track.contentSha256
      : original.track.kind === "original" &&
        english.track.sourceTrackId === original.track.id)
      ? original
      : undefined;
  const tracks = [
    ...(native || !english.track.sourceTrackId ? [english] : []),
    ...(native && native.track.id !== english.track.id ? [native] : []),
    ...(native &&
    preferred &&
    published.preferredTranslationVersionId &&
    preferred.track.kind === "translation" &&
    preferred.track.videoId === videoId &&
    preferred.track.sourceTrackId === native.track.id &&
    languagesEquivalent(preferred.track.language, published.preferredLanguage)
      ? [preferred]
      : []),
  ];
  const matches = tracks.filter(
    (track) =>
      track.track.id === trackId &&
      (!evidence || track.track.version === evidence.transcriptVersion),
  );
  return matches.length === 1 ? matches[0] : undefined;
}

export function targetTranscriptLoad(
  load: TranscriptLoad,
  target: RebuiltSourceTarget | undefined,
): TranscriptLoad {
  if (load.state !== "ready" || !target || !load.published) return load;
  const review = targetReviewTrack(load.published, target);
  if (!review || review === load.transcript) return load;
  return { ...load, transcript: review, text: transcriptText(review) };
}

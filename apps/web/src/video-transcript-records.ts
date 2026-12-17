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
} from "@research-video/contracts";

import { hostedLoggingTracks } from "./clip-request.ts";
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
): { load: TranscriptLoad; keywords: readonly string[] } {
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
  return { load, keywords };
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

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
  worklistYouTubeMediaId,
} from "@research-video/contracts";

import { hostedLoggingTracks } from "./clip-request.ts";
import { useResearchRead } from "./research-catalog.tsx";
import { readSourceWorklist } from "./source-row-processing.ts";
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

// Only a verified in-progress worklist receipt starts this short completion cadence.
const completionPolling = {
  intervalMs: 1_000,
  while: (load: TranscriptLoad) => load.state === "pending",
};

export function useVideoTranscript(
  request: ResearchRequest,
  projectId: string,
  providerMediaId: string | undefined,
  refresh: number,
  sourceId?: string,
): { load: TranscriptLoad; keywords: readonly string[] } {
  const loadTranscript = useCallback(
    async (signal: AbortSignal): Promise<TranscriptLoad> => {
      if (!providerMediaId) return { state: "unavailable" };
      const readPublication = async (): Promise<TranscriptLoad> => {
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
      };
      try {
        return await readPublication();
      } catch (error) {
        if (!(error instanceof ResearchRequestError) || error.status !== 404)
          throw error;
      }
      if (!sourceId) return { state: "unavailable" };
      const [work] = await readSourceWorklist(
        request,
        projectId,
        [sourceId],
        signal,
      );
      if (!work) return { state: "unavailable" };
      if (worklistYouTubeMediaId(work.video) !== providerMediaId)
        throw new ResearchScopeError("Processing does not match this source.");
      if (work.activeTranscriptVersionId || work.processing.state === "ready") {
        // Publication can win the race between the initial 404 and status read.
        // Recheck once, not forever if the publication is missing or unreadable.
        try {
          return await readPublication();
        } catch (error) {
          if (!(error instanceof ResearchRequestError) || error.status !== 404)
            throw error;
          return {
            state: "terminal",
            message:
              "This project has no published English transcript for this video yet. Check the processing status in Sources.",
          };
        }
      }
      switch (work.processing.state) {
        case "queued":
        case "resolving":
        case "acquiring":
        case "transcribing":
        case "translating":
        case "aligning":
        case "uploading":
          return { state: "pending" };
        case "needs_language_confirmation":
          return {
            state: "terminal",
            message: "Confirm the transcript language in Sources to continue.",
          };
        case "failed":
        case "blocked":
        case "canceled":
          return {
            state: "terminal",
            message:
              "Transcript processing " +
              work.processing.state +
              ". Check the processing status in Sources for available actions.",
          };
        default:
          return { state: "unavailable" };
      }
    },
    [projectId, request, providerMediaId, sourceId],
  );
  const enabled = Boolean(providerMediaId);
  const transcript = useResearchRead(
    loadTranscript,
    enabled,
    refresh,
    completionPolling,
  );
  // Keywords only add chips and bold words; without them the text still shows.
  const keywords = useProjectKeywords(request, projectId, enabled, refresh);
  // A failed completion read must not leave a stopped reader showing pending.
  const load: TranscriptLoad =
    transcript.error && transcript.data?.state !== "ready"
      ? { state: "error", message: transcript.error }
      : (transcript.data ?? { state: "loading" });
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

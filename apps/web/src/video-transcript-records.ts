/**
 * What the video source view's transcript column reads (RS-DF-13d, #256): the
 * project's verified publication (preferred display, or English for review), and the project's
 * keywords. Both are existing reads; a 404 means no transcript is published.
 */
import { useCallback, useMemo } from "react";

import {
  ProjectKeywordCatalogSchema,
  CaptionTimingStatusSchema,
  PublishedClipEvidenceTracksSchema,
  languagesEquivalent,
  worklistYouTubeMediaId,
} from "@research-video/contracts";

import { isExactCaptionTimingUpgrade } from "@research-video/transcript";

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
  sameDisplayWords,
  type TranscriptLoad,
} from "./lifted/video-transcript-values.ts";

// Only a verified in-progress worklist receipt starts this short completion cadence.
const completionPolling = {
  intervalMs: 1_000,
  while: (load: TranscriptLoad) =>
    load.state === "pending" ||
    (load.state === "ready" &&
      !load.timingStopped &&
      load.published?.timingUpgrade?.state === "pending"),
};

export function useVideoTranscript(
  request: ResearchRequest,
  projectId: string,
  providerMediaId: string | undefined,
  refresh: number,
  sourceId?: string,
): { load: TranscriptLoad; keywords: readonly string[] } {
  const loadTranscript = useMemo(() => {
    // This cache belongs only to this exact reader identity. Do not carry it
    // across source, project or request/auth changes.
    let previous: Extract<TranscriptLoad, { state: "ready" }> | undefined;
    let transientFailures = 0;
    return async (signal: AbortSignal): Promise<TranscriptLoad> => {
      if (!providerMediaId) return { state: "unavailable" };
      const path = `${projectPath(projectId)}/transcripts/clip-evidence/${encodeURIComponent(providerMediaId)}`;
      const readPublication = async (): Promise<
        Extract<TranscriptLoad, { state: "ready" }>
      > => {
        const published = await readResearch(
          request,
          path + "?captionTiming=1",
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
        const text = transcriptText(transcript);
        const prior = previous;
        const marker = published.timingUpgrade;
        if (
          marker &&
          (!["youtube-manual", "youtube-auto"].includes(
            published.english.track.source,
          ) ||
            (marker.state === "complete"
              ? published.english.track.timingPrecision !== "word" ||
                !published.english.track.alignment
              : published.english.track.timingPrecision === "word" ||
                !!published.english.track.alignment))
        )
          throw new ResearchScopeError(
            "Timing receipt does not match the published caption track.",
          );
        if (
          prior?.published?.timingUpgrade &&
          marker?.state === "complete" &&
          (marker.jobId === prior.published.timingUpgrade.jobId) !==
            (marker.baseTranscriptVersionId ===
              prior.published.timingUpgrade.baseTranscriptVersionId)
        )
          throw new ResearchScopeError(
            "Timing successor does not match the checkpoint.",
          );
        let compatibleBaseId: string | undefined;
        if (
          prior?.published &&
          marker?.state === "complete" &&
          marker.baseTranscriptVersionId ===
            prior.published.transcriptVersionId &&
          marker.jobId === prior.published.timingUpgrade?.jobId
        ) {
          // The exact base pin is necessary but not sufficient: reconstruct
          // the successor from verified bytes, independently of the receipt.
          if (
            !(await isExactCaptionTimingUpgrade(
              prior.published.english,
              published.english,
            ))
          ) {
            signal.throwIfAborted();
            return {
              ...prior,
              timingStopped: true,
              timingNotice:
                "Word timing could not be verified. Captions remain available.",
            };
          }
          if (
            prior.transcript.track.id === prior.published.english.track.id &&
            transcript.track.id === published.english.track.id &&
            sameDisplayWords(prior.text, text)
          )
            compatibleBaseId = marker.baseTranscriptVersionId;
        } else if (
          prior?.published?.transcriptVersionId ===
          published.transcriptVersionId
        ) {
          if (
            (prior.published.timingUpgrade || marker) &&
            JSON.stringify(prior.published.english) !==
              JSON.stringify(published.english)
          )
            throw new ResearchScopeError(
              "Published transcript changed without a new version.",
            );
          // Preserve the handoff proof only if the actual display publication
          // (including preferred language) did not change during a refresh.
          if (
            prior.transcript.track.id === transcript.track.id &&
            prior.transcript.track.version === transcript.track.version
          )
            compatibleBaseId = prior.compatibleBaseId;
        }
        signal.throwIfAborted();
        return {
          state: "ready",
          text,
          transcript,
          published,
          ...(compatibleBaseId ? { compatibleBaseId } : {}),
        };
      };
      const ready = (value: Extract<TranscriptLoad, { state: "ready" }>) => {
        signal.throwIfAborted();
        previous = value;
        transientFailures = 0;
        return value;
      };
      if (
        previous?.published?.timingUpgrade?.state === "pending" &&
        !previous.timingStopped
      ) {
        const prior = previous;
        const base = prior.published!;
        try {
          const status = await readResearch(
            request,
            path + "?captionTiming=status",
            CaptionTimingStatusSchema,
            { signal },
          );
          if (status.transcriptVersionId !== base.transcriptVersionId)
            return ready(await readPublication());
          if (
            !status.timingUpgrade ||
            status.timingUpgrade.jobId !== base.timingUpgrade!.jobId ||
            status.timingUpgrade.baseTranscriptVersionId !==
              base.timingUpgrade!.baseTranscriptVersionId
          )
            throw new ResearchScopeError(
              "Timing status does not match this caption publication.",
            );
          return ready({
            ...prior,
            published: { ...base, timingUpgrade: status.timingUpgrade },
            timingNotice: "",
          });
        } catch (error) {
          signal.throwIfAborted();
          if (
            error instanceof ResearchScopeError ||
            (error instanceof ResearchRequestError &&
              [401, 403, 404].includes(error.status))
          ) {
            previous = undefined;
            throw error;
          }
          // Keep verified text on a transient failure; retry at the same
          // cadence, but stop after three consecutive failures.
          transientFailures++;
          const stopped = transientFailures >= 3;
          previous = {
            ...prior,
            ...(stopped ? { timingStopped: true as const } : {}),
            timingNotice: stopped
              ? "Word timing could not be checked. Reopen the source to try again."
              : "Word timing status temporarily unavailable. Captions remain available.",
          };
          return previous;
        }
      }
      try {
        return ready(await readPublication());
      } catch (error) {
        if (
          previous &&
          (error instanceof ResearchScopeError ||
            (error instanceof ResearchRequestError &&
              [401, 403, 404].includes(error.status)))
        ) {
          previous = undefined;
          throw error;
        }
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
          return ready(await readPublication());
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
    };
  }, [projectId, request, providerMediaId, sourceId]);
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

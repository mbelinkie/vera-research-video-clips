/**
 * What the video source view's transcript column reads (RS-DF-13d, #256): the
 * project's verified publication (preferred display, or English for review), and the project's
 * keywords. Both are existing reads; a 404 means no transcript is published.
 */
import type { ProjectKeywordPhrase } from "./project-keyword-phrases.ts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import {
  ClipEvidenceVersionSchema,
  NormalizedTranscriptSchema,
  ProjectKeywordCatalogSchema,
  TranscriptWordTimingStatusSchema,
  isCurrentClipEvidence,
  languagesEquivalent,
  normalizeProjectKeywordPhrase,
  worklistYouTubeMediaId,
  type PublishedClipEvidenceTracks,
  type TranscriptWordTimingStatus,
} from "@research-video/contracts";
import {
  matchesKeywordTrackEvidence,
  ValidatedClipEvidenceTracksSchema,
} from "@research-video/transcript";

import type { DesktopPreferredEvidencePolicy } from "./capture-frame-save.ts";
import type { RebuiltSourceTarget } from "./source-route.ts";
import {
  transcriptEvidenceSelection,
  hostedLoggingTracks,
} from "./clip-request.ts";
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

/** Word times are measured after the captions are readable, often for minutes. */
const wordTimingPolling = {
  intervalMs: 5_000,
  while: (status: TranscriptWordTimingStatus) => status.state === "pending",
};

export function useVideoTranscript(
  request: ResearchRequest,
  projectId: string,
  providerMediaId: string | undefined,
  refresh: number,
  sourceId?: string,
): {
  load: TranscriptLoad;
  evidenceLoad: TranscriptLoad;
  keywords: readonly ProjectKeywordPhrase[];
  /** Whether word times are on their way for the captions on screen. */
  wordTiming: TranscriptWordTimingStatus | undefined;
  /** The server refused this publication: the next refresh downloads it again,
   * even if its version has not changed. */
  distrust(): void;
} {
  const { loadTranscript, distrust } = useMemo(() => {
    // The last publication this exact reader validated, for this project,
    // video and signed-in member. A refresh reuses it only while the server
    // still names the same versions (#694); a full read forgets it first.
    let held:
      | (TranscriptLoad & {
          state: "ready";
          published: PublishedClipEvidenceTracks;
        })
      | undefined;
    const distrust = () => void (held = undefined);
    const loadTranscript = async (
      signal: AbortSignal,
    ): Promise<TranscriptLoad> => {
      if (!providerMediaId) return { state: "unavailable" };
      const kept = held;
      if (kept) {
        const version = await readResearch(
          request,
          `${projectPath(projectId)}/transcripts/clip-evidence-version/${encodeURIComponent(providerMediaId)}`,
          ClipEvidenceVersionSchema,
          { signal },
          // Refused, missing or unreadable: the full read below decides.
        ).catch(() => undefined);
        signal.throwIfAborted();
        if (
          held === kept &&
          version &&
          isCurrentClipEvidence(kept.published, version)
        )
          return kept;
        held = undefined;
      }
      const readPublication = async (): Promise<TranscriptLoad> => {
        const published = await readResearch(
          request,
          `${projectPath(projectId)}/transcripts/clip-evidence/${encodeURIComponent(providerMediaId)}?form=compact`,
          ValidatedClipEvidenceTracksSchema,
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
        held = {
          state: "ready",
          text: transcriptText(transcript),
          transcript,
          published,
        };
        return held;
      };
      try {
        return await readPublication();
      } catch (error) {
        if (!(error instanceof ResearchRequestError) || error.status !== 404)
          throw error;
      }
      const original = await readKeptOriginal(
        request,
        projectId,
        providerMediaId,
        signal,
      );
      if (original)
        return {
          state: "ready",
          text: transcriptText(original),
          transcript: original,
          foreign: true,
        };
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
    };
    return { loadTranscript, distrust };
  }, [projectId, request, providerMediaId, sourceId]);
  const enabled = Boolean(providerMediaId);
  const [timedRefresh, setTimedRefresh] = useState(0);
  const transcript = useResearchRead(
    loadTranscript,
    enabled,
    refresh + timedRefresh,
    completionPolling,
  );
  const { status: wordTiming, timedVersion } = useWordTimingArrival(
    request,
    projectId,
    providerMediaId,
    transcript.data?.state === "ready" ? transcript.data.published : undefined,
  );
  const lastTimedVersion = useRef(timedVersion);
  useEffect(() => {
    if (lastTimedVersion.current === timedVersion) return;
    lastTimedVersion.current = timedVersion;
    // The same reader refreshes in place: the captions stay up meanwhile.
    if (timedVersion) setTimedRefresh((count) => count + 1);
  }, [timedVersion]);
  // Keywords only add chips and bold words; without them the text still shows.
  const keywords = useProjectKeywords(request, projectId, enabled, refresh);
  // A failed completion read must not leave a stopped reader showing pending.
  const load: TranscriptLoad =
    transcript.error && transcript.data?.state !== "ready"
      ? {
          state: "error",
          message: transcript.error,
          ...(transcript.retrying ? { retrying: true } : {}),
        }
      : (transcript.data ?? { state: "loading" });
  // Retained review text is useful after a transient failure, but it must
  // not authorize a fresh desktop save or a new exact evidence target.
  const evidenceLoad: TranscriptLoad = transcript.error
    ? { state: "error", message: transcript.error }
    : evidenceOnly(load);
  return { load, evidenceLoad, keywords, wordTiming, distrust };
}

/** A foreign original can be read, but clips need English beside it. */
export function evidenceOnly(load: TranscriptLoad): TranscriptLoad {
  return load.state === "ready" && load.foreign
    ? { state: "unavailable" }
    : load;
}

/** The transcript of a foreign video nobody has put into English yet. */
async function readKeptOriginal(
  request: ResearchRequest,
  projectId: string,
  providerMediaId: string,
  signal: AbortSignal,
) {
  try {
    const original = await readResearch(
      request,
      `${projectPath(projectId)}/transcripts/original/${encodeURIComponent(providerMediaId)}`,
      NormalizedTranscriptSchema,
      { signal },
    );
    if (original.track.videoId !== providerMediaId)
      throw new ResearchScopeError(
        "The original transcript is for another video.",
      );
    return original;
  } catch (error) {
    if (error instanceof ResearchRequestError && error.status === 404)
      return undefined;
    throw error;
  }
}

/**
 * The version that carries measured word times for the captions on screen, once
 * it is published. A failed status read is not a transcript problem: the
 * captions stay readable and usable as evidence.
 */
function useWordTimingArrival(
  request: ResearchRequest,
  projectId: string,
  providerMediaId: string | undefined,
  published: PublishedClipEvidenceTracks | undefined,
): {
  status: TranscriptWordTimingStatus | undefined;
  timedVersion: string | undefined;
} {
  const track = published?.english.track;
  const versionId = published?.transcriptVersionId;
  const loadStatus = useCallback(
    (signal: AbortSignal) =>
      readResearch(
        request,
        `${projectPath(projectId)}/transcripts/word-timing/${encodeURIComponent(providerMediaId ?? "")}`,
        TranscriptWordTimingStatusSchema,
        { signal },
      ),
    // A newly published version starts its own wait.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [projectId, request, providerMediaId, versionId],
  );
  const waits = Boolean(
    track &&
    track.videoId === providerMediaId &&
    track.timingPrecision !== "word" &&
    !track.alignment &&
    // Translated text keeps its caption timing.
    !track.sourceTrackId,
  );
  const read = useResearchRead(loadStatus, waits, 0, wordTimingPolling).data;
  // A status read for another version says nothing about these captions.
  const status = waits ? read : undefined;
  return {
    status: status?.transcriptVersionId === versionId ? status : undefined,
    timedVersion:
      status?.state === "ready" && status.transcriptVersionId !== versionId
        ? status.transcriptVersionId
        : undefined,
  };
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

/** One list, so a render without keywords does not mark a transcript again. */
const noPhrases: readonly ProjectKeywordPhrase[] = [];

/** Enabled labels and alternate phrases with their language, in the project's
 * order. `keywordPhrasesFor` picks the ones for the text on screen. */
export function useProjectKeywords(
  request: ResearchRequest,
  projectId: string,
  enabled: boolean,
  refresh: number,
): readonly ProjectKeywordPhrase[] {
  return (
    useProjectKeywordRead(request, projectId, enabled, refresh).data?.phrases ??
    noPhrases
  );
}

/** Unlike the phrases-only hook, this distinguishes a pending/refused
 * catalog from an authorized catalog that really has no enabled keywords, and
 * also gives each keyword with its own phrases. */
export function useProjectKeywordRead(
  request: ResearchRequest,
  projectId: string,
  enabled: boolean,
  refresh: number,
) {
  const loadKeywords = useCallback(
    async (signal: AbortSignal) => {
      const catalog = await readResearch(
        request,
        `${projectPath(projectId)}/keywords`,
        ProjectKeywordCatalogSchema,
        { signal },
      );
      // The implicit label alias and the same phrase in another language
      // must not repeat a phrase that any language already covers.
      const phrases = new Map<string, ProjectKeywordPhrase>();
      const keywords: { label: string; phrases: ProjectKeywordPhrase[] }[] = [];
      for (const keyword of catalog.keywords) {
        if (!keyword.enabled) continue;
        const own = [
          // The keyword itself always matches.
          { phrase: keyword.label, language: "mul" },
          ...keyword.aliases
            .filter((alias) => alias.enabled)
            .map(({ phrase, language }) => ({ phrase, language })),
        ];
        keywords.push({ label: keyword.label, phrases: own });
        for (const { phrase, language } of own) {
          const normalized = normalizeProjectKeywordPhrase(phrase);
          const key = JSON.stringify([language, normalized]);
          if (
            !phrases.has(key) &&
            !phrases.has(JSON.stringify(["mul", normalized]))
          )
            phrases.set(key, { phrase, language });
        }
      }
      return { phrases: [...phrases.values()], keywords };
    },
    [projectId, request],
  );
  return useResearchRead(loadKeywords, enabled, refresh);
}

/** Resolve review tracks from the same scoped publication, independently of
 * the preferred logging role. A missing or mismatched derivative is not evidence. */
export function targetReviewTrack(
  published: PublishedClipEvidenceTracks,
  target: RebuiltSourceTarget,
) {
  const { original, english, preferred } = published;
  const videoId = target.providerMediaId;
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
  const match = matches.length === 1 ? matches[0] : undefined;
  if (
    match &&
    target.kind === "keyword" &&
    target.segmentIds &&
    !matchesKeywordTrackEvidence(match, {
      ...target,
      segmentIds: target.segmentIds,
    })
  )
    return undefined;
  return match;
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

import {
  TranscriptWorkspaceResponseSchema,
  languagesEquivalent,
  type LibrarySource,
  type NormalizedTranscript,
} from "@research-video/contracts";
import { z } from "zod";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  getResearchSource,
  projectPath,
  readResearch,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import type { RebuiltSourceTarget } from "./source-route.ts";

export type OfflineVideoTarget = {
  projectId: string;
  catalogVideoId: string;
  providerMediaId: string;
  canonicalUrl: string;
  transcriptVersionId?: string;
};

/** Only the selected, project-scoped YouTube row or exact navigation intent
 * supplies this identity. Linked catalog videos use their video ID as the
 * source ID (migration 0053); the broker still checks the actual project link
 * and offline capability, including for historical unlinked rows. */
export function offlineVideoTarget(
  projectId: string,
  sourceId: string | undefined,
  source: LibrarySource | undefined,
  target: RebuiltSourceTarget | undefined,
): OfflineVideoTarget | undefined {
  if (!sourceId) return;
  if (
    target &&
    (target.projectId !== projectId || target.sourceId !== sourceId)
  )
    return;
  if (
    source &&
    (source.projectId !== projectId ||
      source.id !== sourceId ||
      source.kind !== "youtube")
  )
    return;
  const identity = source?.sourceIdentity;
  if (identity && identity.provider !== "youtube") return;
  const media =
    identity?.providerMediaId ??
    source?.providerMediaId ??
    target?.providerMediaId;
  if (!media || !/^[A-Za-z0-9_-]{11}$/u.test(media)) return;
  try {
    const url =
      identity?.canonicalUrl ??
      target?.canonicalUrl ??
      `https://www.youtube.com/watch?v=${media}`;
    const normalized = normalizeYouTubeUrl(url);
    if (
      normalized.videoId !== media ||
      normalized.canonicalUrl !== url ||
      (target &&
        (target.providerMediaId !== media || target.canonicalUrl !== url))
    )
      return;
    return {
      projectId,
      catalogVideoId: sourceId,
      providerMediaId: media,
      canonicalUrl: url,
      ...(target?.kind === "keyword"
        ? { transcriptVersionId: target.transcriptVersionId }
        : {}),
    };
  } catch {
    return;
  }
}

export type OfflineVideoReceipt = {
  transcriptVersionId: string;
  transcript: NormalizedTranscript;
  preferredUnavailable: boolean;
};

export type SourceRead =
  | { kind: "online"; source: LibrarySource }
  | { kind: "offline"; cache: OfflineVideoReceipt };

export async function readSourceWithOfflineCache(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  target: OfflineVideoTarget | undefined,
  preferredLanguage: string,
  signal: AbortSignal,
): Promise<SourceRead> {
  try {
    return {
      kind: "online",
      source: await getResearchSource(request, projectId, sourceId, signal),
    };
  } catch (error) {
    // Only explicit temporary service unavailability is eligible; malformed,
    // denied and missing cloud details never authorize another read.
    if (
      !(error instanceof ResearchRequestError) ||
      ![502, 503, 504].includes(error.status) ||
      error.code === "configuration_required" ||
      !target ||
      target.projectId !== projectId ||
      target.catalogVideoId !== sourceId
    )
      throw error;
  }
  signal.throwIfAborted();
  const params = new URLSearchParams({ preferredLanguage });
  const cache = await readResearch(
    request,
    `${projectPath(projectId)}/videos/${encodeURIComponent(target.catalogVideoId)}/transcript?${params}`,
    TranscriptWorkspaceResponseSchema,
    { signal },
    "local",
  ).catch((error: unknown) => {
    signal.throwIfAborted();
    // Do not leave a previously online editable source mounted after a failed
    // offline resolution. A missing cache is not permission to reuse its UI.
    throw new ResearchScopeError(
      error instanceof ResearchRequestError
        ? error.message
        : "The exact verified offline transcript is unavailable.",
    );
  });
  if (
    cache.source !== "verified-local-cache" ||
    cache.catalogState !== "offline_cached" ||
    cache.projectId !== projectId ||
    cache.catalogVideoId !== sourceId ||
    cache.english.track.videoId !== target.providerMediaId ||
    (cache.sourceIdentity &&
      (cache.sourceIdentity.provider !== "youtube" ||
        cache.sourceIdentity.providerMediaId !== target.providerMediaId ||
        cache.sourceIdentity.canonicalUrl !== target.canonicalUrl)) ||
    (target.transcriptVersionId !== undefined &&
      target.transcriptVersionId !== cache.transcriptVersionId) ||
    !languagesEquivalent(
      cache.preferred.state === "ready"
        ? cache.preferred.transcript.track.language
        : cache.preferred.targetLanguage,
      preferredLanguage,
    )
  ) {
    throw new ResearchScopeError(
      "The verified offline transcript does not match the selected source or language.",
    );
  }
  signal.throwIfAborted();
  return {
    kind: "offline",
    cache: {
      transcriptVersionId: cache.transcriptVersionId,
      preferredUnavailable: cache.preferred.state !== "ready",
      transcript:
        cache.preferred.state === "ready"
          ? cache.preferred.transcript
          : cache.english,
    },
  };
}

/** A refusal invalidates this selected receipt, not just its current display.
 * A later outage cannot resurrect a receipt denied by an authoritative read.
 * Reopening from a fresh list or exact navigation intent creates new eligibility;
 * recreating a reader for the same selection (for example, language changes)
 * must preserve invalidation. */
export function createScopedSourceReader(
  request: ResearchRequest,
  projectId: string,
  sourceId: string,
  target: OfflineVideoTarget | undefined,
  preferredLanguage: string,
  verifyOnline?: (source: LibrarySource) => LibrarySource,
  requireVerifiedSource = false,
  eligibility: { target: OfflineVideoTarget | undefined } = { target },
) {
  return async (signal: AbortSignal): Promise<SourceRead> => {
    try {
      const result = await readSourceWithOfflineCache(
        request,
        projectId,
        sourceId,
        eligibility.target,
        preferredLanguage,
        signal,
      );
      signal.throwIfAborted();
      if (result.kind === "online") verifyOnline?.(result.source);
      if (result.kind === "online" && eligibility.target) {
        const eligible = eligibility.target;
        const current = offlineVideoTarget(
          projectId,
          sourceId,
          result.source,
          undefined,
        );
        if (
          !current ||
          current.providerMediaId !== eligible.providerMediaId ||
          current.canonicalUrl !== eligible.canonicalUrl
        )
          eligibility.target = undefined;
      }
      return result;
    } catch (error) {
      if (
        !signal.aborted &&
        (error instanceof ResearchScopeError ||
          error instanceof z.ZodError ||
          (error instanceof ResearchRequestError &&
            [401, 403, 404].includes(error.status)))
      )
        eligibility.target = undefined;
      if (
        (target || requireVerifiedSource) &&
        error instanceof z.ZodError &&
        !signal.aborted
      )
        throw new ResearchScopeError(
          "The source receipt could not be verified.",
        );
      throw error;
    }
  };
}

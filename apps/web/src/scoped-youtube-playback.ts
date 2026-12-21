import type { LibrarySource } from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { matchingYouTubeSource } from "./source-route.ts";
import type { AdmittedYouTubeIdentity } from "./source-bulk-intake.ts";

export type ScopedYouTubePlayback = {
  request: ResearchRequest;
  identity: AdmittedYouTubeIdentity;
};

export function scopedPlayback(
  seed: ScopedYouTubePlayback | undefined,
  request: ResearchRequest,
  projectId: string,
  sourceId: string | undefined,
  authorized: boolean,
) {
  if (
    !authorized ||
    seed?.request !== request ||
    seed.identity.projectId !== projectId ||
    seed.identity.sourceId !== sourceId
  )
    return undefined;
  try {
    const normalized = normalizeYouTubeUrl(seed.identity.canonicalUrl);
    if (
      normalized.videoId === seed.identity.videoId &&
      normalized.canonicalUrl === seed.identity.canonicalUrl
    )
      return seed.identity;
  } catch {
    // A malformed identity cannot confer playback authority.
  }
  return undefined;
}

export function verifyPlaybackSource(
  source: LibrarySource,
  seed: AdmittedYouTubeIdentity | undefined,
) {
  if (
    seed &&
    (source.id !== seed.sourceId ||
      !matchingYouTubeSource([source], seed.projectId, seed.canonicalUrl))
  )
    throw new ResearchScopeError(
      "The source's video identity changed. Reopen the source.",
    );
  return source;
}

export function currentPlaybackVideoId(
  authorized: boolean,
  refused: boolean | undefined,
  admittedId: string | undefined,
  detailsId: string | undefined,
) {
  if (
    !authorized ||
    refused ||
    (admittedId && detailsId && admittedId !== detailsId)
  )
    return undefined;
  return detailsId ?? admittedId;
}

/** A verified admission is only provisional; any authoritative refusal or
 * previously revoked seed disables it until a fresh scoped open. */
export function eligibleEarlyPlayback(
  identity: AdmittedYouTubeIdentity | undefined,
  revoked: boolean | undefined,
  sourceRefused: boolean | undefined,
  detailsRefused: string | undefined,
) {
  return !revoked && !sourceRefused && !detailsRefused ? identity : undefined;
}

/** Admission alone is never authority to author or save a capture. */
export function hydratedCaptureAuthority(
  hasDetails: boolean,
  canWrite: boolean,
) {
  return hasDetails && canWrite;
}

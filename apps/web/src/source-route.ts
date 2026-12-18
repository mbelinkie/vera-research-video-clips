import type { LibrarySource } from "@research-video/contracts";
import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  listAllSources,
  type ResearchRequest,
} from "./research-library-data.ts";

/** Link intake opens only a project-scoped, exact canonical YouTube identity.
 * An unmatched link is handed to the existing explicit batch preflight. */
export function matchingYouTubeSource(
  sources: readonly LibrarySource[],
  projectId: string,
  url: string,
) {
  const normalized = normalizeYouTubeUrl(url);
  const matches = sources.filter((source) => {
    if (source.projectId !== projectId || source.kind !== "youtube")
      return false;
    const identity = source.sourceIdentity;
    // Legacy receipts may carry providerMediaId instead of sourceIdentity.
    if (identity)
      return (
        identity.provider === "youtube" &&
        identity.providerMediaId === normalized.videoId &&
        identity.canonicalUrl === normalized.canonicalUrl
      );
    return source.providerMediaId === normalized.videoId;
  });
  if (matches.length > 1)
    throw new Error(
      "More than one source matches this video in the selected project.",
    );
  return matches[0];
}

export async function findYouTubeSource(
  request: ResearchRequest,
  projectId: string,
  url: string,
  signal: AbortSignal,
) {
  const normalized = normalizeYouTubeUrl(url);
  const sources = await listAllSources(request, projectId, signal);
  signal.throwIfAborted();
  return {
    canonicalUrl: normalized.canonicalUrl,
    source: matchingYouTubeSource(sources, projectId, normalized.canonicalUrl),
  };
}

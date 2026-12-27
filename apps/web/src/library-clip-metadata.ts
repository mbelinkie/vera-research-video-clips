import {
  ClipCandidateSchema,
  ClipTagNameSchema,
  LibraryItemSchema,
  UpdateItemRequestSchema,
  type LibraryItem,
  type LibrarySource,
  clipExportProviderMediaId,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

import { normalizeYouTubeUrl } from "@research-video/providers";
import {
  matchesRebuiltTarget,
  type LocalClipTarget,
  type AudioSelectionTarget,
  type RebuiltSourceTarget,
} from "./source-route.ts";

export type LibraryClip = Extract<LibraryItem, { kind: "clip" }>;

/** Append without replacing or normalizing the user's existing draft. */
export function appendSuggestedTopic(draft: string, suggestion: string) {
  const parsed = ClipTagNameSchema.safeParse(suggestion);
  if (!parsed.success || /[,\n]/u.test(parsed.data)) return draft;
  const key = (topic: string) =>
    topic.trim().normalize("NFKC").toLocaleLowerCase("en-US");
  if (draft.split(/[,\n]/u).some((topic) => key(topic) === key(parsed.data)))
    return draft;
  return draft.trim() ? `${draft}, ${parsed.data}` : parsed.data;
}

function exactClip(item: LibraryItem, baseline: LibraryClip): LibraryClip {
  if (
    item.kind !== "clip" ||
    item.projectId !== baseline.projectId ||
    item.id !== baseline.id ||
    item.sourceId !== baseline.sourceId
  )
    throw new ResearchScopeError(
      "Clip receipt did not match this Library item.",
    );
  return item;
}

function itemPath(item: LibraryClip) {
  return `${projectPath(item.projectId)}/items/${encodeURIComponent(item.id)}`;
}

export async function readClipMetadata(
  request: ResearchRequest,
  baseline: LibraryClip,
  signal?: AbortSignal,
) {
  const latest = exactClip(
    await readResearch(
      request,
      itemPath(baseline),
      LibraryItemSchema,
      signal ? { signal } : undefined,
    ),
    baseline,
  );
  if (latest.version < baseline.version)
    throw new ResearchScopeError("Clip metadata is older than this draft.");
  return latest;
}

export async function saveClipMetadata(
  request: ResearchRequest,
  baseline: LibraryClip,
  notes: string,
  topics: string[],
) {
  // The canonical item API updates both legacy clip candidates and new items
  // under the same editorial version check, without changing the range.
  const command = UpdateItemRequestSchema.parse({
    expectedVersion: baseline.version,
    notes,
    topics,
  });
  const saved = exactClip(
    await readResearch(
      request,
      itemPath(baseline),
      LibraryItemSchema,
      jsonWrite("PATCH", command),
    ),
    baseline,
  );
  if (saved.version !== baseline.version + 1)
    throw new ResearchScopeError("Unexpected clip metadata save version.");
  return saved;
}

export async function readExactClipCandidate(
  request: ResearchRequest,
  item: LibraryClip,
  signal: AbortSignal,
) {
  try {
    const clip = await readResearch(
      request,
      `${projectPath(item.projectId)}/clips/${encodeURIComponent(item.id)}`,
      ClipCandidateSchema,
      { signal },
    );
    // The project_library_items view maps candidate id and video_id directly
    // to the Library item's id and source_id. Never match by title or range.
    if (
      clip.projectId !== item.projectId ||
      clip.id !== item.id ||
      clip.catalogVideoId !== item.sourceId
    )
      throw new ResearchScopeError("Export status did not match this clip.");
    return clip;
  } catch (error) {
    // New Library-only clips do not have a legacy export candidate. A missing
    // receipt is not evidence that an export has never been requested.
    if (error instanceof ResearchRequestError && error.status === 404)
      return null;
    throw error;
  }
}

export async function readClipExportStatus(
  request: ResearchRequest,
  item: LibraryClip,
  signal: AbortSignal,
) {
  const clip = await readExactClipCandidate(request, item, signal);
  return clip?.exportStatus ?? null;
}

/** The clip as it is now, refused if its range is no longer the one shown. */
async function readUnchangedClip(
  request: ResearchRequest,
  item: LibraryClip,
  signal: AbortSignal,
) {
  const latest = await readClipMetadata(request, item, signal);
  signal.throwIfAborted();
  if (
    latest.version !== item.version ||
    latest.content.startMs !== item.content.startMs ||
    latest.content.endMs !== item.content.endMs
  )
    throw new ResearchScopeError(
      "The Library clip changed. Reopen the current item.",
    );
  return latest;
}

/** Where a local video's clip opens: its saved range, checked as it opens. */
export async function readLocalClipTarget(
  request: ResearchRequest,
  item: LibraryClip,
  source: LibrarySource,
  intentId: string,
  signal: AbortSignal,
): Promise<LocalClipTarget> {
  if (
    source.kind !== "local_video" ||
    source.id !== item.sourceId ||
    source.projectId !== item.projectId
  )
    throw new ResearchScopeError(
      "The clip source did not match this Library item.",
    );
  await readUnchangedClip(request, item, signal);
  return {
    kind: "local_clip",
    intentId,
    projectId: item.projectId,
    sourceId: item.sourceId,
    clipId: item.id,
    startMs: item.content.startMs,
    endMs: item.content.endMs,
  };
}

/** Resolve a fresh Library item and, if present, its exact legacy candidate.
 * A Library-only clip has a real saved range but no candidate selection. */
export async function readLibraryClipSourceTarget(
  request: ResearchRequest,
  item: LibraryClip,
  source: LibrarySource,
  intentId: string,
  signal: AbortSignal,
): Promise<RebuiltSourceTarget> {
  const videoId =
    source.sourceIdentity?.providerMediaId ?? source.providerMediaId;
  if (!videoId || !/^[A-Za-z0-9_-]{11}$/u.test(videoId))
    throw new ResearchScopeError("The clip source is unavailable.");
  const canonicalUrl = normalizeYouTubeUrl(
    "https://www.youtube.com/watch?v=" + videoId,
  ).canonicalUrl;
  const target = {
    kind: "clip" as const,
    intentId,
    projectId: item.projectId,
    sourceId: item.sourceId,
    providerMediaId: videoId,
    canonicalUrl,
    clipId: item.id,
    startMs: item.content.startMs,
    endMs: item.content.endMs,
  };
  if (!matchesRebuiltTarget(target, source, item.projectId))
    throw new ResearchScopeError(
      "The clip source did not match this Library item.",
    );
  const latest = await readUnchangedClip(request, item, signal);
  const candidate = await readExactClipCandidate(request, latest, signal);
  signal.throwIfAborted();
  if (!candidate)
    return {
      ...target,
      fallbackNotice:
        "This Library clip has no legacy candidate; opening the saved range.",
    };
  if (
    candidate.version !== latest.version ||
    candidate.selection.exportStartMs !== target.startMs ||
    candidate.selection.exportEndMs !== target.endMs ||
    clipExportProviderMediaId(candidate.video) !== videoId ||
    candidate.video.canonicalUrl !== canonicalUrl
  )
    throw new ResearchScopeError(
      "The saved clip candidate no longer matches this Library item.",
    );
  return { ...target, selection: candidate.selection };
}

export type LibraryAudio = Extract<LibraryItem, { kind: "audio" }>;

/** A fresh exact item read, not a title or range lookup. */
export async function readAudioSelectionTarget(
  request: ResearchRequest,
  item: LibraryAudio,
  source: LibrarySource,
  intentId: string,
  signal: AbortSignal,
): Promise<AudioSelectionTarget> {
  if (
    source.kind !== "audio" ||
    source.id !== item.sourceId ||
    source.projectId !== item.projectId
  )
    throw new ResearchScopeError(
      "The audio source did not match this Library item.",
    );
  const latest = await readResearch(
    request,
    `${projectPath(item.projectId)}/items/${encodeURIComponent(item.id)}`,
    LibraryItemSchema,
    { signal },
  );
  signal.throwIfAborted();
  if (
    latest.kind !== "audio" ||
    latest.id !== item.id ||
    latest.projectId !== item.projectId ||
    latest.sourceId !== item.sourceId ||
    latest.version !== item.version ||
    latest.content.startMs !== item.content.startMs ||
    latest.content.endMs !== item.content.endMs
  )
    throw new ResearchScopeError(
      "The Library audio selection changed. Reopen the current item.",
    );
  return {
    kind: "audio_selection",
    intentId,
    projectId: item.projectId,
    sourceId: item.sourceId,
    itemId: item.id,
    startMs: latest.content.startMs,
    endMs: latest.content.endMs,
  };
}

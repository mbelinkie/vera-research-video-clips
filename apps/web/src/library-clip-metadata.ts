import {
  ClipCandidateSchema,
  ClipTagNameSchema,
  LibraryItemSchema,
  UpdateItemRequestSchema,
  type LibraryItem,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchRequestError,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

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
) {
  const latest = exactClip(
    await readResearch(request, itemPath(baseline), LibraryItemSchema),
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

import {
  CreateTranscriptionBatchResponseSchema,
  ProjectVideoWorklistPageSchema,
  RetryTranscriptionBatchItemResponseSchema,
  type CreateTranscriptionBatchResponse,
  type ProjectVideoWorklistItem,
  type TranscriptionBatchItem,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";
import { payloadIdempotencyKey } from "./batch-item-cancel.ts";
import type { SourceRowData } from "./source-row-data.ts";

// The worklist chooses the authoritative latest processing item for a project
// video, including project-local batches omitted from the ordinary batch list.
// Never choose a batch by URL/title or by the order in which requests finish.
export function exactProcessingItem(
  projectId: string,
  work: ProjectVideoWorklistItem,
  detail: CreateTranscriptionBatchResponse,
): TranscriptionBatchItem {
  const { batchId, batchItemId } = work.processing;
  const matches = detail.items.filter((item) => item.id === batchItemId);
  const item = matches[0];
  if (
    work.projectId !== projectId ||
    detail.batch.projectId !== projectId ||
    detail.batch.id !== batchId ||
    matches.length !== 1 ||
    !item ||
    item.batchId !== batchId ||
    item.catalogVideoId !== work.video.id ||
    [item.languageGate?.providerEvidence, item.languageGate?.decision].some(
      (evidence) =>
        evidence &&
        (evidence.projectId !== projectId ||
          evidence.videoId !== work.video.id),
    )
  )
    throw new ResearchScopeError("Processing does not match this source.");
  return item;
}

export async function readSourceWorklist(
  request: ResearchRequest,
  projectId: string,
  sourceIds: readonly string[],
  signal: AbortSignal,
) {
  const remaining = new Set(sourceIds);
  const found: ProjectVideoWorklistItem[] = [];
  const cursors = new Set<string>();
  const base = projectPath(projectId);
  let cursor: string | undefined;
  // Read only until the currently visible source IDs are found. The list can
  // be filtered or sorted differently from the canonical worklist.
  while (remaining.size) {
    const params = new URLSearchParams({ limit: "50", view: "all" });
    if (cursor) params.set("cursor", cursor);
    const page = await readResearch(
      request,
      base + "/worklist?" + params,
      ProjectVideoWorklistPageSchema,
      { signal },
    );
    if (page.items.some((item) => item.projectId !== projectId))
      throw new ResearchScopeError(
        "Processing list belongs to another project.",
      );
    for (const item of page.items)
      if (remaining.delete(item.video.id)) found.push(item);
    cursor = page.nextCursor;
    if (!cursor) break;
    if (cursors.has(cursor) || cursors.size >= 200)
      throw new ResearchScopeError("Unable to resolve the processing list.");
    cursors.add(cursor);
  }
  return found;
}

export async function readSourceProcessing(
  request: ResearchRequest,
  projectId: string,
  sourceIds: readonly string[],
  signal: AbortSignal,
) {
  const found = await readSourceWorklist(request, projectId, sourceIds, signal);
  const base = projectPath(projectId);
  const details = new Map<string, CreateTranscriptionBatchResponse>();
  const items = new Map<string, TranscriptionBatchItem>();
  const transcriptReadyIds = new Set<string>();
  for (const work of found) {
    const { batchId, batchItemId, state } = work.processing;
    // Only a published active version is positive transcript evidence. A
    // not_requested projection can still point at a canceling item; a newer
    // actionable item remains available even when an older transcript exists.
    if (work.activeTranscriptVersionId) transcriptReadyIds.add(work.video.id);
    if (!batchId || !batchItemId || state === "ready") continue;
    let detail = details.get(batchId);
    if (!detail) {
      detail = await readResearch(
        request,
        base + "/transcription-batches/" + encodeURIComponent(batchId),
        CreateTranscriptionBatchResponseSchema,
        { signal },
      );
      details.set(batchId, detail);
    }
    const item = exactProcessingItem(projectId, work, detail);
    if (item.state !== "ready_for_review") items.set(work.video.id, item);
  }
  return { items, transcriptReadyIds };
}

// Use the authoritative item already resolved for this row, not a batch
// search, a source URL, or a new transcription submission.
export function sourceItemRetryable(item: TranscriptionBatchItem) {
  return Boolean(
    item.catalogVideoId &&
    item.state === "failed" &&
    item.error?.retryable === true,
  );
}

export async function retrySourceItem(
  request: ResearchRequest,
  projectId: string,
  item: TranscriptionBatchItem,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  if (!sourceItemRetryable(item))
    throw new ResearchScopeError("This source is not eligible for retry.");
  const expectedVersion = item.version;
  // Stable across ambiguous failures/reloads of this exact failed version.
  const idempotencyKey = await payloadIdempotencyKey(
    "source-transcription-retry",
    { projectId, batchId: item.batchId, itemId: item.id, expectedVersion },
  );
  signal.throwIfAborted();
  const receipt = await readResearch(
    request,
    projectPath(projectId) +
      "/transcription-batches/" +
      encodeURIComponent(item.batchId) +
      "/items/" +
      encodeURIComponent(item.id) +
      "/retry",
    RetryTranscriptionBatchItemResponseSchema,
    {
      ...jsonWrite("POST", { idempotencyKey, expectedVersion }),
      signal,
    },
  );
  signal.throwIfAborted();
  if (
    receipt.projectId !== projectId ||
    receipt.batchId !== item.batchId ||
    receipt.item.id !== item.id ||
    receipt.item.batchId !== item.batchId ||
    receipt.item.catalogVideoId !== item.catalogVideoId ||
    receipt.item.version <= expectedVersion ||
    receipt.item.state !== "queued"
  )
    throw new ResearchScopeError("Retry receipt does not match this source.");
  return receipt;
}

export function processingStatus(
  item: TranscriptionBatchItem,
): SourceRowData["status"] {
  switch (item.state) {
    case "ready_for_review":
      return { text: "", tone: "none" };
    case "needs_language_confirmation":
      return { text: "Confirm language", tone: "warn" };
    case "canceling":
      return { text: "Canceling…", tone: "pend" };
    case "canceled":
      return { text: "Canceled", tone: "err" };
    case "failed":
      return { text: "Failed", tone: "err" };
    case "blocked":
      if (item.error?.code === "translation_offered")
        return { text: "Not in English", tone: "warn" };
      return { text: "Needs attention", tone: "err" };
    default:
      return {
        text: item.state[0]!.toUpperCase() + item.state.slice(1),
        tone: "pend",
      };
  }
}

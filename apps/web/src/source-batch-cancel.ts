import {
  CreateTranscriptionBatchResponseSchema,
  TranscriptionBatchListResponseSchema,
  isTranscriptionItemCancelable,
  type TranscriptionBatchItem,
} from "@research-video/contracts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

// Only manually created, non-archived batches appear in the batch list.
// Automatic local processing has its own policy and per-item cancel route.
export async function cancelSourceBatch(
  request: ResearchRequest,
  projectId: string,
  row: TranscriptionBatchItem,
  signal: AbortSignal,
  confirm: (name: string, count: number) => boolean,
) {
  if (!row.catalogVideoId || !isTranscriptionItemCancelable(row.state))
    throw new ResearchScopeError(
      "This source is not eligible for cancellation.",
    );
  const base = projectPath(projectId) + "/transcription-batches";
  const list = await readResearch(
    request,
    base,
    TranscriptionBatchListResponseSchema,
    { signal },
  );
  if (list.batches.some(({ batch }) => batch.projectId !== projectId))
    throw new ResearchScopeError("Batch list belongs to another project.");
  const listed = list.batches.filter(({ batch }) => batch.id === row.batchId);
  if (listed.length !== 1 || listed[0]?.batch.archivedAt)
    throw new ResearchScopeError(
      "This source has no available manual batch. Cancel individual processing instead.",
    );
  const path = base + "/" + encodeURIComponent(row.batchId);
  const target = await readResearch(
    request,
    path,
    CreateTranscriptionBatchResponseSchema,
    { signal },
  );
  const matches = target.items.filter((item) => item.id === row.id);
  if (
    target.batch.projectId !== projectId ||
    target.batch.id !== row.batchId ||
    target.batch.archivedAt ||
    target.batch.dispatchStatus === "canceled" ||
    target.batch.version < listed[0]!.batch.version ||
    matches.length !== 1 ||
    matches[0]?.catalogVideoId !== row.catalogVideoId ||
    matches[0]?.version !== row.version ||
    !isTranscriptionItemCancelable(matches[0].state) ||
    target.items.some((item) => item.batchId !== row.batchId) ||
    new Set(target.items.map((item) => item.id)).size !== target.items.length
  )
    throw new ResearchScopeError(
      "The batch changed. Refresh before canceling.",
    );
  const count = target.items.filter((item) =>
    isTranscriptionItemCancelable(item.state),
  ).length;
  signal.throwIfAborted();
  if (!confirm(target.batch.name, count)) return undefined;
  signal.throwIfAborted();
  const result = await readResearch(
    request,
    path + "/control",
    CreateTranscriptionBatchResponseSchema,
    {
      ...jsonWrite("POST", {
        action: "cancel_all",
        expectedVersion: target.batch.version,
      }),
      signal,
    },
  );
  signal.throwIfAborted();
  const original = new Map(target.items.map((item) => [item.id, item]));
  if (
    result.batch.projectId !== projectId ||
    result.batch.id !== row.batchId ||
    result.batch.version <= target.batch.version ||
    result.batch.dispatchStatus !== "canceled" ||
    result.items.length !== original.size ||
    new Set(result.items.map((item) => item.id)).size !== original.size ||
    result.items.some((item) => {
      const previous = original.get(item.id);
      return (
        !previous ||
        item.batchId !== row.batchId ||
        item.catalogVideoId !== previous.catalogVideoId ||
        item.version < previous.version
      );
    })
  )
    throw new ResearchScopeError(
      "Cancellation receipt does not match the batch.",
    );
  // No automatic archive, retry, or optimistic sibling updates. The server
  // preserves completed work and shared jobs; callers reread each source.
  return result;
}

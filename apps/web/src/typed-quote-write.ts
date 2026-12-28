import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  createOfflineSourceRequest,
  createTypedQuoteRequest,
  type OfflineSourceDraft,
  type TypedQuoteDraft,
} from "./typed-quote-model.ts";
import {
  jsonWrite,
  projectPath,
  readResearch,
  verifySource,
  verifyItem,
  type ResearchRequest,
} from "./research-library-data.ts";

// Validate both bodies before creating a source; retain its verified ID if
// the quote write fails, and reuse the same idempotency keys on retry.
export async function saveAddTyped({
  request,
  projectId,
  canWrite,
  source,
  quote,
  sourceKey,
  quoteKey,
  existingSourceId,
  signal,
  onSource,
}: {
  request: ResearchRequest;
  projectId: string;
  canWrite: boolean;
  source: OfflineSourceDraft;
  quote: TypedQuoteDraft;
  sourceKey: string;
  quoteKey: string;
  existingSourceId?: string;
  signal: AbortSignal;
  onSource(id: string): void;
}) {
  if (!canWrite || signal.aborted) return;
  const sourceBody = existingSourceId
    ? undefined
    : createOfflineSourceRequest(source, sourceKey);
  const quoteBody = createTypedQuoteRequest(
    existingSourceId ?? crypto.randomUUID(),
    quote,
    quoteKey,
  );
  const base = projectPath(projectId);
  let id = existingSourceId;
  if (!id) {
    const saved = verifySource(
      await readResearch(request, `${base}/sources`, LibrarySourceSchema, {
        ...jsonWrite("POST", sourceBody),
        signal,
      }),
      projectId,
    );
    if (saved.kind !== "offline")
      throw new Error("Expected an offline source.");
    if (signal.aborted) return;
    id = saved.id;
    onSource(id);
  }
  if (signal.aborted) return;
  const item = verifyItem(
    await readResearch(request, `${base}/items`, LibraryItemSchema, {
      ...jsonWrite("POST", { ...quoteBody, sourceId: id }),
      signal,
    }),
    projectId,
    id,
  );
  if (item.kind !== "quote") throw new Error("Expected a saved quote.");
  if (!signal.aborted) return item;
}

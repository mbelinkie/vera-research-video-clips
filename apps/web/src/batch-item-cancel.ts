import {
  CancelTranscriptionBatchItemResponseSchema,
  isTranscriptionItemCancelable,
  type CancelTranscriptionBatchItemResponse,
  type TranscriptionBatchItem,
} from "@research-video/contracts";
import { jsonWrite } from "./research-library-data.ts";

// Per-item Cancel shared by the desktop and hosted web batch workspaces.
// Both call the existing POST …/items/:itemId/cancel endpoint.

type ItemState = TranscriptionBatchItem["state"];

export function batchItemCancelLabel(state: ItemState) {
  return state === "canceling"
    ? "Canceling…"
    : state === "canceled"
      ? "Canceled"
      : "Cancel";
}

export function batchItemCancelVisible(state: ItemState) {
  return (
    isTranscriptionItemCancelable(state) ||
    state === "canceling" ||
    state === "canceled"
  );
}

export function batchItemCancelDisabled(state: ItemState, busy: boolean) {
  return busy || !isTranscriptionItemCancelable(state);
}

export async function payloadIdempotencyKey(scope: string, payload: unknown) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(JSON.stringify(payload)),
  );
  return `${scope}:${Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("")}`;
}

const outcomeMessages: Record<
  CancelTranscriptionBatchItemResponse["outcome"],
  string
> = {
  canceled: "Item canceled.",
  canceling:
    "Cancellation requested. The worker will stop at its next safe checkpoint.",
  already_canceled: "Item was already canceled.",
};

export async function cancelBatchItem(
  request: (path: string, init: RequestInit) => Promise<unknown>,
  projectId: string,
  batchId: string,
  item: Pick<TranscriptionBatchItem, "id" | "version">,
) {
  const idempotencyKey = await payloadIdempotencyKey(
    "transcription-batch-item-cancel",
    { projectId, batchId, itemId: item.id, expectedVersion: item.version },
  );
  const response = CancelTranscriptionBatchItemResponseSchema.parse(
    await request(
      `/api/projects/${projectId}/transcription-batches/${batchId}/items/${item.id}/cancel`,
      // The server reads the body only when it is labeled as JSON.
      jsonWrite("POST", { idempotencyKey, expectedVersion: item.version }),
    ),
  );
  if (
    response.projectId !== projectId ||
    response.batchId !== batchId ||
    response.item.id !== item.id
  )
    throw new Error("Cancel response does not match the requested item.");
  return { ...response, message: outcomeMessages[response.outcome] };
}

import { describe, expect, it } from "vitest";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  TranscriptionItemStateSchema,
  type TranscriptionBatchItem,
} from "@research-video/contracts";

import { BatchItemCancelButton } from "./batch-item-cancel-button.tsx";

import {
  batchItemCancelDisabled,
  batchItemCancelLabel,
  cancelBatchItem,
} from "./batch-item-cancel.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const batchId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const at = "2026-12-10T12:00:00.000Z";

function item(
  state: TranscriptionBatchItem["state"],
  version = 3,
): TranscriptionBatchItem {
  return {
    id: itemId,
    batchId,
    inputIndex: 1,
    input: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
    status: "ready",
    processingNeed: "transcription",
    state,
    reviewStatus: "unreviewed",
    attempt: 1,
    version,
    createdAt: at,
    updatedAt: at,
  } as TranscriptionBatchItem;
}

describe("batch item Cancel (shared by desktop and hosted web)", () => {
  const eligible = new Set<TranscriptionBatchItem["state"]>([
    "needs_language_confirmation",
    "blocked",
    "queued",
    "resolving",
    "acquiring",
    "transcribing",
    "translating",
    "aligning",
    "uploading",
  ]);

  it.each(TranscriptionItemStateSchema.options)(
    "renders the correct control for %s, with and without busy",
    (state) => {
      for (const busy of [false, true]) {
        expect(batchItemCancelDisabled(state, busy)).toBe(
          busy || !eligible.has(state),
        );
        const markup = renderToStaticMarkup(
          createElement(BatchItemCancelButton, {
            item: item(state),
            busy,
            onCancel: () => {},
          }),
        );
        if (eligible.has(state)) {
          expect(markup).toContain(">Cancel</button>");
          expect(markup.includes("disabled=")).toBe(busy);
        } else if (state === "canceling" || state === "canceled") {
          expect(markup).toContain("disabled=");
          expect(markup).toContain(
            state === "canceling"
              ? ">Canceling…</button>"
              : ">Canceled</button>",
          );
        } else {
          expect(markup).toBe("");
        }
      }
    },
  );

  it("keeps the desktop labels and disabled states", () => {
    expect(batchItemCancelLabel("transcribing")).toBe("Cancel");
    expect(batchItemCancelLabel("queued")).toBe("Cancel");
    expect(batchItemCancelLabel("canceling")).toBe("Canceling…");
    expect(batchItemCancelLabel("canceled")).toBe("Canceled");
    expect(batchItemCancelDisabled("transcribing", false)).toBe(false);
    expect(batchItemCancelDisabled("transcribing", true)).toBe(true);
    expect(batchItemCancelDisabled("canceling", false)).toBe(true);
    expect(batchItemCancelDisabled("canceled", false)).toBe(true);
  });

  it("posts the existing endpoint with a stable idempotency key and expected version", async () => {
    const calls: { path: string; body: unknown }[] = [];
    const request = async (path: string, init: RequestInit) => {
      calls.push({ path, body: JSON.parse(String(init.body)) });
      expect(init.method).toBe("POST");
      return {
        projectId,
        batchId,
        item: item("canceling", 4),
        outcome: "canceling",
        jobCancellationRequested: true,
      };
    };
    const first = await cancelBatchItem(
      request,
      projectId,
      batchId,
      item("transcribing"),
    );
    await cancelBatchItem(request, projectId, batchId, item("transcribing"));
    expect(calls[0]!.path).toBe(
      `/api/projects/${projectId}/transcription-batches/${batchId}/items/${itemId}/cancel`,
    );
    expect(calls[0]!.body).toMatchObject({ expectedVersion: 3 });
    expect(calls[0]!.body).toEqual(calls[1]!.body);
    expect(first.item.state).toBe("canceling");
    expect(first.message).toBe(
      "Cancellation requested. The worker will stop at its next safe checkpoint.",
    );
  });

  it("treats already_canceled as a settled, non-error outcome", async () => {
    const result = await cancelBatchItem(
      async () => ({
        projectId,
        batchId,
        item: item("canceled", 5),
        outcome: "already_canceled",
        jobCancellationRequested: false,
      }),
      projectId,
      batchId,
      item("transcribing"),
    );
    expect(result.outcome).toBe("already_canceled");
    expect(result.item.state).toBe("canceled");
    expect(result.message).toBe("Item was already canceled.");
    expect(batchItemCancelLabel(result.item.state)).toBe("Canceled");
  });

  it("reports a directly canceled queued item", async () => {
    const result = await cancelBatchItem(
      async () => ({
        projectId,
        batchId,
        item: item("canceled", 4),
        outcome: "canceled",
        jobCancellationRequested: false,
      }),
      projectId,
      batchId,
      item("queued"),
    );
    expect(result.message).toBe("Item canceled.");
  });

  it("rejects a response for a different item", async () => {
    await expect(
      cancelBatchItem(
        async () => ({
          projectId,
          batchId,
          item: { ...item("canceled"), id: projectId },
          outcome: "canceled",
          jobCancellationRequested: false,
        }),
        projectId,
        batchId,
        item("queued"),
      ),
    ).rejects.toThrow("Cancel response does not match the requested item.");
  });
});

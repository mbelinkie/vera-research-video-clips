import { describe, expect, it, vi } from "vitest";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { cancelSourceBatch } from "./source-batch-cancel.ts";

const { projectId, videoId, siblingId, itemId, siblingItemId, batchId } =
  processingFixture;
const row = processingItem(videoId, itemId);
const sibling = processingItem(siblingId, siblingItemId, "ready_for_review");
const before = processingBatch(projectId, [row, sibling]);
const after = {
  ...before,
  batch: { ...before.batch, dispatchStatus: "canceled", version: 2 },
  items: [{ ...row, state: "canceling", version: row.version + 1 }, sibling],
};
const list = { batches: [{ batch: before.batch, progress: before.progress }] };
const path = `/api/projects/${projectId}/transcription-batches`;

function fixture(
  detail: unknown = before,
  receipt: unknown = after,
  batches: unknown = list,
) {
  return vi.fn(async (url: string, _init?: RequestInit) =>
    Response.json(
      url === path ? batches : url.endsWith("/control") ? receipt : detail,
    ),
  );
}

describe("whole batch cancellation from Sources", () => {
  it("confirms exact name and incomplete count, pins batch version and preserves completed sibling", async () => {
    const request = fixture();
    const confirm = vi.fn(() => true);
    const result = await cancelSourceBatch(
      request,
      projectId,
      row,
      new AbortController().signal,
      confirm,
    );
    expect(confirm).toHaveBeenCalledExactlyOnceWith(before.batch.name, 1);
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      path,
      `${path}/${batchId}`,
      `${path}/${batchId}/control`,
    ]);
    expect(JSON.parse(request.mock.calls[2]![1]!.body as string)).toEqual({
      action: "cancel_all",
      expectedVersion: before.batch.version,
    });
    expect(result?.items).toEqual(after.items);
  });
  it("declining confirmation makes no write", async () => {
    const request = fixture();
    expect(
      await cancelSourceBatch(
        request,
        projectId,
        row,
        new AbortController().signal,
        () => false,
      ),
    ).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("refuses automatic local batches and omitted/archived batches before confirmation", async () => {
    const request = fixture(before, after, { batches: [] });
    const confirm = vi.fn(() => true);
    await expect(
      cancelSourceBatch(
        request,
        projectId,
        row,
        new AbortController().signal,
        confirm,
      ),
    ).rejects.toThrow("no available manual batch");
    expect(confirm).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([
    { ...before, batch: { ...before.batch, projectId: siblingId } },
    { ...before, batch: { ...before.batch, id: siblingId } },
    { ...before, items: [{ ...row, catalogVideoId: siblingId }, sibling] },
    { ...before, items: [{ ...row, version: row.version + 1 }, sibling] },
    { ...before, items: [row, { ...sibling, batchId: siblingId }] },
  ])(
    "refuses stale or mismatched detail before confirmation",
    async (detail) => {
      const request = fixture(detail);
      const confirm = vi.fn(() => true);
      await expect(
        cancelSourceBatch(
          request,
          projectId,
          row,
          new AbortController().signal,
          confirm,
        ),
      ).rejects.toThrow("batch changed");
      expect(confirm).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledTimes(2);
    },
  );
  it.each([
    { ...after, batch: { ...after.batch, projectId: siblingId } },
    { ...after, batch: { ...after.batch, id: siblingId } },
    { ...after, batch: { ...after.batch, version: 1 } },
    { ...after, items: [after.items[0]] },
    { ...after, items: [after.items[0], after.items[0]] },
    {
      ...after,
      items: [after.items[0], { ...sibling, catalogVideoId: videoId }],
    },
  ])("rejects mismatched receipts without retrying", async (receipt) => {
    const request = fixture(before, receipt);
    await expect(
      cancelSourceBatch(
        request,
        projectId,
        row,
        new AbortController().signal,
        () => true,
      ),
    ).rejects.toThrow("receipt does not match");
    expect(request).toHaveBeenCalledTimes(3);
  });
  it("rejects an authorization or project change during confirmation before writing", async () => {
    const request = fixture();
    const controller = new AbortController();
    await expect(
      cancelSourceBatch(request, projectId, row, controller.signal, () => {
        controller.abort();
        return true;
      }),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type {
  CreateTranscriptionBatchResponse,
  ProjectVideoWorklistItem,
  TranscriptionBatchItem,
} from "@research-video/contracts";
import {
  exactProcessingItem,
  processingStatus,
  readSourceProcessing,
  retrySourceItem,
} from "./source-row-processing.ts";
import { SourceRowProcessingControls } from "./source-row-processing-controls.tsx";
import {
  processingFixture,
  processingItem,
  processingWorklistItem,
  processingBatch,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { liftedSourceRowValues } from "./lifted/sources-row-values.ts";

const item = {
  id: "item",
  batchId: "batch",
  catalogVideoId: "video",
  state: "transcribing",
  status: "ready",
  version: 4,
} as TranscriptionBatchItem;
const work = {
  projectId: "project",
  video: { id: "video" },
  processing: { batchId: "batch", batchItemId: "item" },
} as ProjectVideoWorklistItem;
const detail = {
  batch: { id: "batch", projectId: "project" },
  items: [{ ...item, id: "sibling", catalogVideoId: "other" }, item],
} as CreateTranscriptionBatchResponse;

describe("Sources processing item identity", () => {
  it("selects the exact authoritative item, never a sibling", () => {
    expect(exactProcessingItem("project", work, detail)).toBe(item);
  });
  it.each([
    {
      providerEvidence: { projectId: "other", videoId: "video" },
    },
    {
      providerEvidence: { projectId: "project", videoId: "other" },
    },
    {
      decision: { projectId: "other", videoId: "video" },
    },
    {
      decision: { projectId: "project", videoId: "other" },
    },
  ])("refuses language evidence outside the selected project/video", (gate) => {
    const wrong = {
      ...item,
      languageGate: gate,
    } as unknown as TranscriptionBatchItem;
    expect(() =>
      exactProcessingItem("project", work, {
        ...detail,
        items: [wrong],
      }),
    ).toThrow("Processing does not match this source.");
  });
  it.each([
    { ...detail, batch: { ...detail.batch, projectId: "other" } },
    { ...detail, batch: { ...detail.batch, id: "other" } },
    { ...detail, items: [{ ...item, batchId: "other" }] },
    { ...detail, items: [{ ...item, catalogVideoId: "other" }] },
    { ...detail, items: [item, item] },
    { ...detail, items: [] },
  ])("refuses a mismatched batch or item", (wrong) => {
    expect(() => exactProcessingItem("project", work, wrong)).toThrow(
      "Processing does not match this source.",
    );
  });
  it("refuses a worklist receipt for another project", () => {
    expect(() =>
      exactProcessingItem("project", { ...work, projectId: "other" }, detail),
    ).toThrow();
  });
  it("reports safe real states without arbitrary worker messages", () => {
    expect(processingStatus(item)).toEqual({
      text: "Transcribing",
      tone: "pend",
    });
    expect(
      processingStatus({ ...item, state: "needs_language_confirmation" }),
    ).toEqual({
      text: "Confirm language",
      tone: "warn",
    });
    expect(processingStatus({ ...item, state: "canceling" }).text).toBe(
      "Canceling…",
    );
    expect(processingStatus({ ...item, state: "ready_for_review" }).tone).toBe(
      "none",
    );
    expect(
      processingStatus({
        ...item,
        state: "failed",
        error: { code: "x", message: "/secret/file" },
      }),
    ).toEqual({ text: "Failed", tone: "err" });
  });
  it("exposes cancellation only to writers and only for an eligible item", () => {
    const render = (
      canWrite: boolean,
      state: TranscriptionBatchItem["state"],
    ) =>
      renderToStaticMarkup(
        createElement(SourceRowProcessingControls, {
          item: { ...item, state },
          canWrite,
          projectId: "project",
          title: "Exact source",
          request: vi.fn(),
          refresh: vi.fn(),
        }),
      );
    expect(render(true, "transcribing")).toContain(
      'aria-label="Cancel transcription for Exact source"',
    );
    expect(render(false, "transcribing")).not.toContain("<button");
    expect(render(true, "canceling")).not.toContain("<button");
    expect(render(true, "failed")).not.toContain("<button");
  });
  it("shows Retry for a writer's exact retryable failed Sources row only", () => {
    const failed = {
      ...processingItem(
        processingFixture.videoId,
        processingFixture.itemId,
        "failed",
      ),
      error: {
        code: "transient",
        message: "Generated failure",
        retryable: true,
      },
    };
    const render = (item: TranscriptionBatchItem, canWrite: boolean) =>
      renderToStaticMarkup(
        createElement(SourceRowProcessingControls, {
          item,
          canWrite,
          projectId: processingFixture.projectId,
          title: "B",
          request: vi.fn(),
          refresh: vi.fn(),
        }),
      );
    expect(render(failed, true)).toContain(
      'aria-label="Retry transcription for B"',
    );
    expect(render(failed, false)).not.toContain("<button");
    expect(
      render({ ...failed, error: { ...failed.error, retryable: false } }, true),
    ).not.toContain("<button");
    expect(render({ ...failed, state: "queued" }, true)).not.toContain(
      'aria-label="Retry transcription for B"',
    );
  });
  it("does not open a source when a processing control is clicked", () => {
    const onOpen = vi.fn();
    const values = liftedSourceRowValues(
      {
        id: "video",
        title: "Source",
        kindLabel: "YouTube",
        family: "foot",
        sub: "",
        length: "",
        status: processingStatus(item),
        date: "",
        logged: "None yet",
      },
      {
        wide: true,
        fresh: false,
        hidden: false,
        onOpen,
        onToggleHidden: vi.fn(),
      },
    );
    values.rowClick({
      target: {
        closest: (selector: string) =>
          selector.includes("[data-source-processing]") ? {} : null,
      },
    } as never);
    expect(onOpen).not.toHaveBeenCalled();
    values.rowClick({ target: { closest: () => null } } as never);
    expect(onOpen).toHaveBeenCalledOnce();
  });
});

describe("Sources processing reads through the existing contracts", () => {
  const { projectId, videoId, siblingId, itemId, siblingItemId, batchId } =
    processingFixture;
  const active = processingItem(videoId, itemId);
  const sibling = processingItem(siblingId, siblingItemId, "canceling");
  const batch = processingBatch(projectId, [active, sibling]);
  const workPage = (items: TranscriptionBatchItem[], nextCursor?: string) => ({
    items: items.map((item) => processingWorklistItem(projectId, item)),
    total: 2,
    ...(nextCursor ? { nextCursor } : {}),
  });
  it("uses all needed worklist pages and one exact batch read, including canceling", async () => {
    const request = vi.fn(async (path: string) =>
      Response.json(
        path.includes("/transcription-batches/")
          ? batch
          : path.includes("cursor=")
            ? workPage([sibling])
            : workPage([active], "next"),
      ),
    );
    const result = await readSourceProcessing(
      request,
      projectId,
      [videoId, siblingId],
      new AbortController().signal,
    );
    expect([...result.items.entries()]).toEqual([
      [videoId, active],
      [siblingId, sibling],
    ]);
    expect(result.transcriptReadyIds.size).toBe(0);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/worklist?limit=50&view=all`,
      `/api/projects/${projectId}/worklist?limit=50&view=all&cursor=next`,
      `/api/projects/${projectId}/transcription-batches/${batchId}`,
    ]);
  });
  it("retains only exact requested published versions without extra worklist or batch reads", async () => {
    const published = {
      ...processingWorklistItem(projectId, active),
      activeTranscriptVersionId: itemId,
      processing: { state: "ready", attempt: 1, updatedAt: active.updatedAt },
    };
    const missing = {
      ...processingWorklistItem(projectId, sibling),
      processing: { state: "ready", attempt: 1, updatedAt: sibling.updatedAt },
    };
    const unrelated = {
      ...published,
      video: { ...published.video, id: batchId },
    };
    const request = vi.fn(async () =>
      Response.json({ items: [unrelated, published, missing], total: 3 }),
    );
    const result = await readSourceProcessing(
      request,
      projectId,
      [videoId, siblingId],
      new AbortController().signal,
    );
    expect([...result.transcriptReadyIds]).toEqual([videoId]);
    expect(result.items.size).toBe(0);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("keeps newer failed or canceling items actionable despite an active transcript", async () => {
    const failed = processingItem(videoId, itemId, "failed");
    const withPublished = (item: TranscriptionBatchItem) => ({
      ...processingWorklistItem(projectId, item),
      activeTranscriptVersionId: itemId,
    });
    const request = vi.fn(async (path: string) =>
      Response.json(
        path.includes("/transcription-batches/")
          ? processingBatch(projectId, [failed, sibling])
          : {
              items: [withPublished(failed), withPublished(sibling)],
              total: 2,
            },
      ),
    );
    const result = await readSourceProcessing(
      request,
      projectId,
      [videoId, siblingId],
      new AbortController().signal,
    );
    expect([...result.transcriptReadyIds]).toEqual([videoId, siblingId]);
    expect(result.items.get(videoId)).toEqual(failed);
    expect(processingStatus(result.items.get(videoId)!)).toEqual({
      text: "Failed",
      tone: "err",
    });
    expect(result.items.get(siblingId)).toEqual(sibling);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("does not read anything for an empty requested source list", async () => {
    const request = vi.fn();
    const result = await readSourceProcessing(
      request,
      projectId,
      [],
      new AbortController().signal,
    );
    expect(result.items.size).toBe(0);
    expect(result.transcriptReadyIds.size).toBe(0);
    expect(request).not.toHaveBeenCalled();
  });

  it("does not make a detail request after an ignored scope cancellation", async () => {
    const controller = new AbortController();
    const request = vi.fn(async () => {
      controller.abort();
      return Response.json(workPage([active]));
    });
    await expect(
      readSourceProcessing(request, projectId, [videoId], controller.signal),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("rejects an authoritative page from another project before reading detail", async () => {
    const request = vi.fn(async () =>
      Response.json({
        items: [
          {
            ...processingWorklistItem(siblingId, active),
            activeTranscriptVersionId: itemId,
          },
        ],
        total: 1,
      }),
    );
    await expect(
      readSourceProcessing(
        request,
        projectId,
        [videoId],
        new AbortController().signal,
      ),
    ).rejects.toThrow("Processing list belongs to another project.");
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("Exact Sources item retry", () => {
  const { projectId, videoId, itemId, batchId, siblingId, siblingItemId } =
    processingFixture;
  const a = processingItem(siblingId, siblingItemId, "ready_for_review");
  const b = {
    ...processingItem(videoId, itemId, "failed"),
    error: { code: "transient", message: "Generated failure", retryable: true },
  };
  const c = processingItem(
    "019fbb95-cd76-7920-93fa-000000000019",
    "019fbb95-cd76-7920-93fa-000000000020",
    "queued",
  );
  const queued = processingItem(videoId, itemId, "queued", b.version + 1);
  const receipt = { projectId, batchId, item: queued, outcome: "queued" };
  const path = `/api/projects/${projectId}/transcription-batches/${batchId}/items/${itemId}/retry`;
  const signal = new AbortController().signal;
  it("posts only B's exact batch/item/version and retains the key after an ambiguous failure", async () => {
    let items = [a, b, c];
    const request = vi.fn(async (target: string, init?: RequestInit) => {
      expect(target).toBe(path);
      expect(init?.method).toBe("POST");
      expect(init?.signal).toBe(signal);
      items = items.map((candidate) =>
        candidate.id === itemId ? queued : candidate,
      );
      if (request.mock.calls.length === 1) throw new Error("Lost receipt");
      return Response.json(receipt);
    });
    await expect(
      retrySourceItem(request, projectId, b, signal),
    ).rejects.toThrow("Lost receipt");
    await expect(
      retrySourceItem(request, projectId, b, signal),
    ).resolves.toEqual(receipt);
    expect(request).toHaveBeenCalledTimes(2);
    const bodies = request.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies[0]).toEqual({
      expectedVersion: b.version,
      idempotencyKey: expect.stringMatching(
        /^source-transcription-retry:[a-f0-9]{64}$/,
      ),
    });
    expect(bodies[1]).toEqual(bodies[0]);
    expect(items).toEqual([a, queued, c]);
  });
  it.each([
    a,
    c,
    { ...b, catalogVideoId: undefined },
    { ...b, error: { ...b.error, retryable: false } },
  ])("does not submit an ineligible item", async (item) => {
    const request = vi.fn();
    await expect(
      retrySourceItem(request, projectId, item, signal),
    ).rejects.toThrow("not eligible");
    expect(request).not.toHaveBeenCalled();
  });
  it("derives a new intent for a different authoritative failed version", async () => {
    const request = vi.fn(async (_path: string, init?: RequestInit) => {
      const { expectedVersion } = JSON.parse(String(init?.body));
      return Response.json({
        ...receipt,
        item: { ...queued, version: expectedVersion + 1 },
      });
    });
    await retrySourceItem(request, projectId, b, signal);
    await retrySourceItem(
      request,
      projectId,
      { ...b, version: b.version + 1 },
      signal,
    );
    const bodies = request.mock.calls.map(([, init]) =>
      JSON.parse(String(init?.body)),
    );
    expect(bodies.map(({ expectedVersion }) => expectedVersion)).toEqual([
      b.version,
      b.version + 1,
    ]);
    expect(bodies[0].idempotencyKey).not.toBe(bodies[1].idempotencyKey);
  });
  it.each([
    { ...receipt, projectId: siblingId },
    { ...receipt, batchId: siblingId },
    { ...receipt, item: { ...queued, id: siblingItemId } },
    { ...receipt, item: { ...queued, batchId: siblingId } },
    { ...receipt, item: { ...queued, catalogVideoId: siblingId } },
    { ...receipt, item: { ...queued, version: b.version } },
    { ...receipt, item: { ...queued, state: "failed" } },
  ])("rejects a mismatched or stale acknowledgement", async (wrong) => {
    const request = vi.fn(async () => Response.json(wrong));
    await expect(
      retrySourceItem(request, projectId, b, signal),
    ).rejects.toThrow("Retry receipt does not match this source.");
    expect(request).toHaveBeenCalledTimes(1);
  });
  it.each([403, 409, 503])(
    "does not fall back after HTTP %s",
    async (status) => {
      const request = vi.fn(async () => Response.json({}, { status }));
      await expect(
        retrySourceItem(request, projectId, b, signal),
      ).rejects.toMatchObject({ status });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
  it("ignores an acknowledgement after the row's scope was canceled", async () => {
    const controller = new AbortController();
    const request = vi.fn(async () => {
      controller.abort();
      return Response.json(receipt);
    });
    await expect(
      retrySourceItem(request, projectId, b, controller.signal),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    await expect(
      retrySourceItem(request, projectId, b, controller.signal),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

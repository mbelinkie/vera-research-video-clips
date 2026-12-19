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

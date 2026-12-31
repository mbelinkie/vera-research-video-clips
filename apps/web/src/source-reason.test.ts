import type { LibrarySource } from "@research-video/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  readSourceReason,
  saveSourceReason,
  attachSourceReason,
  SourceReasonController,
  verifyAddedWebPage,
} from "./source-reason.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const reason = {
  text: "Evidence",
  updatedBy: sourceId,
  updatedByName: "Editor",
  updatedAt: "2026-11-19T12:00:00.000Z",
};
const empty = { projectId, sourceId, reasonVersion: 0, reason: null };
const saved = { ...empty, reasonVersion: 1, reason };
const signal = () => new AbortController().signal;
const response = (body: unknown, status = 200) =>
  Response.json(body, { status });

describe("shared source reason", () => {
  it("reads only exact scope and rejects foreign receipts", async () => {
    const request = vi.fn(async () =>
      response({ ...empty, sourceId: projectId }),
    );
    await expect(
      readSourceReason(request, projectId, sourceId, signal()),
    ).rejects.toThrow();
  });
  it("uses independent version, verified attribution and trimmed text", async () => {
    const request = vi.fn(async (..._args: unknown[]) => response(saved));
    expect(
      await saveSourceReason(request, empty, " Evidence ", signal()),
    ).toEqual(saved);
    expect(request.mock.calls[0]?.[0]).toBe(
      `/api/projects/${projectId}/sources/${sourceId}/reason`,
    );
    expect(
      JSON.parse((request.mock.calls[0]?.[1] as RequestInit).body as string),
    ).toEqual({ reason: "Evidence", expectedReasonVersion: 0 });
  });
  it("does not attach a blank note or replace a different shared note", async () => {
    const request = vi.fn(async () => response(saved));
    expect(
      await attachSourceReason(request, projectId, sourceId, "", signal()),
    ).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(
      await attachSourceReason(
        request,
        projectId,
        sourceId,
        "Another",
        signal(),
      ),
    ).toMatchObject({ draft: "Another" });
    expect(request).toHaveBeenCalledTimes(1);
  });
  it("keeps the draft on conflict and refuses an over-limit write", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(response(empty))
      .mockResolvedValueOnce(response({}, 409));
    expect(
      await attachSourceReason(
        request,
        projectId,
        sourceId,
        "Evidence",
        signal(),
      ),
    ).toMatchObject({ draft: "Evidence" });
    await expect(
      saveSourceReason(request, empty, "x".repeat(201), signal()),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("does not publish an aborted write receipt", async () => {
    const abort = new AbortController();
    const request = vi.fn(async () => {
      abort.abort();
      return response(saved);
    });
    await expect(
      saveSourceReason(request, empty, "Evidence", abort.signal),
    ).rejects.toThrow();
  });
});

describe("Why controller", () => {
  it("does not write on cancel or as a viewer", async () => {
    const request = vi.fn(async () => response(saved));
    const viewer = new SourceReasonController(
      request,
      projectId,
      sourceId,
      false,
    );
    await viewer.load();
    viewer.toggle();
    viewer.edit();
    viewer.change("new");
    await viewer.save();
    expect(viewer.snapshot()).toMatchObject({
      editing: false,
      confirmed: saved,
    });
    const writer = new SourceReasonController(
      request,
      projectId,
      sourceId,
      true,
    );
    await writer.load();
    writer.toggle();
    writer.edit();
    writer.change("new");
    writer.cancel();
    await writer.save();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("retains the draft across conflicts and requires reload before retry", async () => {
    const other = {
      ...saved,
      reasonVersion: 2,
      reason: { ...reason, text: "Other" },
    };
    const final = {
      ...saved,
      reasonVersion: 3,
      reason: { ...reason, text: "Mine" },
    };
    const request = vi
      .fn()
      .mockResolvedValueOnce(response(saved))
      .mockResolvedValueOnce(response({}, 409))
      .mockResolvedValueOnce(response(other))
      .mockResolvedValueOnce(response(final));
    const controller = new SourceReasonController(
      request,
      projectId,
      sourceId,
      true,
    );
    await controller.load();
    controller.toggle();
    controller.edit();
    controller.change("x".repeat(201));
    expect(controller.snapshot()).toMatchObject({
      draft: "x".repeat(200),
      over: true,
    });
    controller.change("Mine");
    await controller.save();
    expect(controller.snapshot()).toMatchObject({
      draft: "Mine",
      needsReload: true,
      confirmed: saved,
    });
    await controller.save();
    expect(request).toHaveBeenCalledTimes(2);
    await controller.load();
    expect(controller.snapshot()).toMatchObject({
      draft: "Mine",
      needsReload: false,
      confirmed: other,
    });
    await controller.save();
    expect(controller.snapshot()).toMatchObject({
      confirmed: final,
      editing: false,
    });
  });
  it("preserves an unattached Why draft on Escape until explicit Cancel", async () => {
    const resolved = vi.fn();
    const request = vi.fn(async () => response(saved));
    const controller = new SourceReasonController(
      request,
      projectId,
      sourceId,
      true,
      { draft: "Mine", error: "Review the existing note" },
      undefined,
      resolved,
    );
    await controller.load();
    controller.escape();
    expect(controller.snapshot()).toMatchObject({
      open: true,
      editing: true,
      draft: "Mine",
      confirmed: saved,
    });
    expect(resolved).not.toHaveBeenCalled();
    controller.cancel();
    expect(resolved).toHaveBeenCalledTimes(1);
  });
  it("closes an untouched edit on Escape and keeps a changed one", async () => {
    const controller = new SourceReasonController(
      vi.fn(async () => response(saved)),
      projectId,
      sourceId,
      true,
    );
    await controller.load();
    controller.edit();
    controller.change("Changed words");
    controller.escape();
    expect(controller.snapshot()).toMatchObject({
      open: true,
      draft: "Changed words",
    });
    controller.cancel();
    controller.edit();
    controller.escape();
    expect(controller.snapshot()).toMatchObject({ open: false });
  });
  it("rejects a late response after leaving the exact scope", async () => {
    let resolve!: (value: Response) => void;
    const request = vi
      .fn()
      .mockResolvedValueOnce(response(empty))
      .mockImplementationOnce(
        () =>
          new Promise<Response>((r) => {
            resolve = r;
          }),
      );
    const controller = new SourceReasonController(
      request,
      projectId,
      sourceId,
      true,
    );
    await controller.load();
    controller.toggle();
    controller.change("Evidence");
    const saving = controller.save();
    controller.dispose();
    resolve(response(saved));
    await saving;
    expect(controller.snapshot().confirmed).toEqual(empty);
    await controller.save();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("matches a failed local page by submitted URL, and reuses canonical tracking variants", () => {
    const source = {
      id: sourceId,
      projectId,
      kind: "web_page",
      version: 1,
      bibliography: {},
      details: {
        submittedUrl: "https://example.org/article/",
        extraction: { status: "failed", reason: "unavailable" },
      },
    } as LibrarySource;
    expect(
      verifyAddedWebPage(
        source,
        projectId,
        "https://example.org/article?utm_source=search",
      ),
    ).toBe(source);
    expect(() =>
      verifyAddedWebPage(source, projectId, "https://example.org/another"),
    ).toThrow();
    expect(() =>
      verifyAddedWebPage(source, sourceId, "https://example.org/article"),
    ).toThrow();
  });
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AddSourceActions,
  AddSourceDialog,
  dispatchAddAction,
  emptyOfflineDraft,
  linkAction,
  saveAddTyped,
  type AddAction,
} from "./add-source-dialog.tsx";
import { emptyTypedQuoteDraft } from "./typed-quote-model.ts";
import type { ResearchRequest } from "./research-library-data.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const otherProject = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee3f";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const source = {
  id: sourceId,
  projectId,
  kind: "offline",
  bibliography: {},
  details: { subtype: "book" },
  version: 1,
};
const item = {
  id: itemId,
  projectId,
  sourceId,
  kind: "quote",
  createdBy: otherProject,
  createdAt: "2026-11-19T12:00:00.000Z",
  updatedAt: "2026-11-19T12:00:00.000Z",
  version: 1,
  notes: "",
  topics: [],
  content: { text: "  exact quote\n" },
};

function options(request: ResearchRequest) {
  return {
    request,
    projectId,
    canWrite: true,
    source: {
      ...emptyOfflineDraft(),
      subtype: "book" as const,
      title: "A real book",
      authors: "Book author",
      notes: "Why it matters",
    },
    quote: {
      ...emptyTypedQuoteDraft(),
      text: item.content.text,
      speaker: "Quoted person",
      page: "Page 12",
    },
    sourceKey: "source-intent-1",
    quoteKey: "quote-intent-1",
    signal: new AbortController().signal,
    onSource: vi.fn(),
  };
}

describe("Add source controller", () => {
  it("opens without fetching or dispatching and renders the actual link choices; cancel has no write", () => {
    const request = vi.fn<ResearchRequest>();
    const onLaunch = vi.fn(),
      onClose = vi.fn(),
      onSaved = vi.fn();
    const markup = renderToStaticMarkup(
      createElement(AddSourceDialog, {
        request,
        projectId,
        canWrite: true,
        pilot: true,
        canChooseFile: false,
        onLaunch,
        onClose,
        onSaved,
      }),
    );
    expect(markup).toContain('role="dialog"');
    expect(markup).toContain(">Web page URL</button>");
    expect(markup).toContain(">Image URL</button>");
    expect(markup).toContain(">Audio URL</button>");
    expect(markup).toContain(">YouTube URL</button>");
    expect(markup).toContain(">Cancel</button>");
    expect(markup).not.toContain("fixture picker");
    expect(markup).toContain("Source notes are supported for Typed sources.");
    expect(request).not.toHaveBeenCalled();
    expect(onLaunch).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    // Cancel is solely a close callback; the end-to-end test also exercises Escape.
    onClose();
    expect(request).not.toHaveBeenCalled();
  });

  it("routes actual explicit branch actions only for writable, idle sessions", () => {
    const actions: AddAction[] = [
      "web",
      "youtube",
      "image",
      "audio-url",
      "file",
      "quote",
    ];
    const launch = vi.fn();
    for (const action of actions) {
      dispatchAddAction(false, false, action, launch, "https://example.org/");
      dispatchAddAction(true, true, action, launch);
    }
    expect(launch).not.toHaveBeenCalled();
    for (const action of actions)
      dispatchAddAction(true, false, action, launch, "https://example.org/");
    expect(launch.mock.calls).toEqual(
      actions.map((action) => [action, "https://example.org/"]),
    );
    expect(linkAction("https://youtu.be/M7lc1UVf-VE")).toBe("youtube");
    expect(linkAction("https://youtube.example/watch?v=M7lc1UVf-VE")).toBe(
      "web",
    );
    for (const kind of ["link", "file", "typed", "pdf"] as const) {
      const markup = renderToStaticMarkup(
        createElement(AddSourceActions, {
          kind,
          canWrite: false,
          busy: false,
          pilot: true,
          launch,
        }),
      );
      expect(markup.match(/<button/g)?.length ?? 0).toBe(
        markup.match(/disabled=""/g)?.length ?? 0,
      );
    }
  });

  it("writes a real offline source then an exact quote; reuses source for another quote", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(source))
      .mockResolvedValueOnce(Response.json(item))
      .mockResolvedValueOnce(Response.json(item));
    const input = options(request);
    await expect(saveAddTyped(input)).resolves.toMatchObject({
      id: itemId,
      sourceId,
    });
    expect(input.onSource).toHaveBeenCalledExactlyOnceWith(sourceId);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/sources`,
      `/api/projects/${projectId}/items`,
    ]);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      kind: "offline",
      idempotencyKey: "source-intent-1",
      details: { subtype: "book", notes: "Why it matters" },
      bibliography: { authors: { value: ["Book author"] } },
    });
    expect(JSON.parse(String(request.mock.calls[1]?.[1]?.body))).toMatchObject({
      kind: "quote",
      sourceId,
      idempotencyKey: "quote-intent-1",
      content: {
        text: item.content.text,
        speaker: "Quoted person",
        location: "Page 12",
      },
    });
    await saveAddTyped({
      ...input,
      existingSourceId: sourceId,
      quoteKey: "quote-intent-2",
    });
    expect(request.mock.calls[2]?.[0]).toBe(`/api/projects/${projectId}/items`);
    expect(input.onSource).toHaveBeenCalledTimes(1);
  });

  it("refuses writes without permission or after cancellation; validates both bodies before any POST", async () => {
    const request = vi.fn<ResearchRequest>();
    const input = options(request);
    await saveAddTyped({ ...input, canWrite: false });
    const abort = new AbortController();
    abort.abort();
    await saveAddTyped({ ...input, signal: abort.signal });
    await expect(
      saveAddTyped({ ...input, quote: emptyTypedQuoteDraft() }),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });

  it("rejects a cross-project source and aborts between source and quote", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(
        Response.json({ ...source, projectId: otherProject }),
      );
    const input = options(request);
    await expect(saveAddTyped(input)).rejects.toThrow("selected project");
    expect(input.onSource).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(1);
    const abort = new AbortController();
    const cancelled = vi.fn<ResearchRequest>(async () => {
      abort.abort();
      return Response.json(source);
    });
    await expect(
      saveAddTyped({ ...options(cancelled), signal: abort.signal }),
    ).resolves.toBeUndefined();
    expect(cancelled).toHaveBeenCalledTimes(1);
  });

  it("rejects mismatched quote responses and preserves the verified source on quote failure", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(source))
      .mockResolvedValueOnce(
        Response.json({ ...item, sourceId: otherProject }),
      );
    const input = options(request);
    await expect(saveAddTyped(input)).rejects.toThrow(
      "selected project or source",
    );
    expect(input.onSource).toHaveBeenCalledExactlyOnceWith(sourceId);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

import { createPendingPdfLinks } from "./pending-pdf-links.ts";
import { addPdf } from "./add-source-intake.ts";
import { liftedAddSourceValues } from "./lifted/add-source-values.ts";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  AudioUrlImportSchema,
  BatchOptionsSchema,
  ImportWebPageRequestSchema,
  StillUrlImportSchema,
} from "@research-video/contracts";
import {
  AddFileWebPanel,
  AddSourceActions,
  AddSourceDialog,
  admittedSingleVideoInput,
  canOpenQuoteSourceChooser,
  dispatchAddAction,
  linkAction,
  linkHandoffUrl,
  openSingleYouTube,
  resolveAddedVideo,
  verifyAdmittedYouTubeIdentity,
  type AddAction,
} from "./add-source-dialog.tsx";
import { SourceBulkIntakePanel } from "./source-bulk-intake-panel.tsx";
import {
  emptyOfflineDraft,
  emptyTypedQuoteDraft,
} from "./typed-quote-model.ts";
import { saveAddTyped } from "./typed-quote-write.ts";
import type { CreateTranscriptionBatchResponse } from "@research-video/contracts";
import {
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const otherProject = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee3f";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const source = {
  id: sourceId,
  projectId,
  kind: "offline",
  bibliography: {},
  details: { subtype: "book", entry: "typed", notes: "Why it matters" },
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
  it("refuses a non-PDF or foreign project URL receipt before confirmation", async () => {
    const request = vi.fn<ResearchRequest>();
    const write = {
      request,
      projectId,
      key: "pdf-intent",
      signal: new AbortController().signal,
    };
    const pdf = { ...source, kind: "pdf", details: { pageCount: 1 } };
    request.mockResolvedValueOnce(Response.json(source, { status: 201 }));
    await expect(
      addPdf(write, "https://example.org/report.pdf"),
    ).rejects.toThrow("saved PDF could not be verified");
    request.mockResolvedValueOnce(
      Response.json({ ...pdf, projectId: otherProject }, { status: 201 }),
    );
    await expect(
      addPdf(write, "https://example.org/report.pdf"),
    ).rejects.toThrow("Source does not belong");
    request.mockResolvedValueOnce(Response.json(pdf, { status: 201 }));
    await expect(
      addPdf(write, "https://example.org/report.pdf"),
    ).resolves.toEqual({ id: sourceId });
  });

  it("offers the alternate source chooser only before a typed draft or source receipt exists", () => {
    const draft = emptyOfflineDraft();
    const quote = emptyTypedQuoteDraft();
    expect(canOpenQuoteSourceChooser(draft, quote)).toBe(true);
    expect(
      canOpenQuoteSourceChooser({ ...draft, subtype: "book" }, quote),
    ).toBe(true);
    expect(
      canOpenQuoteSourceChooser({ ...draft, title: "My source" }, quote),
    ).toBe(false);
    expect(
      canOpenQuoteSourceChooser(draft, { ...quote, text: "My quote" }),
    ).toBe(false);
    expect(
      canOpenQuoteSourceChooser(draft, { ...quote, topics: ["Evidence"] }),
    ).toBe(false);
    expect(canOpenQuoteSourceChooser(draft, quote, sourceId)).toBe(false);
  });

  it("opens without fetching or dispatching and renders the design's link panel only; cancel has no write", () => {
    const request = vi.fn<ResearchRequest>();
    const onAdded = vi.fn(),
      onChooseTypedSource = vi.fn(),
      onClose = vi.fn(),
      onSaved = vi.fn();
    const markup = renderToStaticMarkup(
      createElement(AddSourceDialog, {
        pendingPdfLinks: createPendingPdfLinks(),
        request,
        projectId,
        canWrite: true,
        pilot: true,
        canChooseFile: false,
        onAdded,
        onChooseTypedSource,
        onBatchCreated: vi.fn(),
        onClose,
        onSaved,
      }),
    );
    expect(markup).toContain('role="dialog"');
    // r14's Link panel is one field: no per-kind buttons (RS-DF-12, #255).
    for (const label of [
      "Web page URL",
      "Image URL",
      "Audio URL",
      "YouTube URL",
    ])
      expect(markup).not.toContain(`>${label}</button>`);
    expect(markup).toContain('data-f="addurl"');
    expect(markup).toContain(">Bulk add</button>");
    expect(markup).toContain(">Cancel</button>");
    expect(markup).not.toContain("fixture picker");
    // Why this? is the design's Why added note: same markup and help text,
    // shared only after a confirmed source add.
    expect(markup).toContain(
      "Shown as “Why added” next to the title when teammates open the source.",
    );
    expect(markup).not.toContain("<fieldset disabled");
    // The design names its ids after its frame (F1280, compact F1024).
    expect(markup).toContain('aria-labelledby="add-F1280"');
    expect(request).not.toHaveBeenCalled();
    expect(onAdded).not.toHaveBeenCalled();
    expect(onChooseTypedSource).not.toHaveBeenCalled();
    expect(onSaved).not.toHaveBeenCalled();
    // Cancel is solely a close callback; the end-to-end test also exercises Escape.
    onClose();
    expect(request).not.toHaveBeenCalled();
  });

  it("saves nothing without permission to add, whatever is ready", () => {
    const markup = renderToStaticMarkup(
      createElement(AddSourceDialog, {
        pendingPdfLinks: createPendingPdfLinks(),
        request: vi.fn<ResearchRequest>(),
        projectId,
        canWrite: false,
        pilot: true,
        canChooseFile: false,
        onAdded: vi.fn(),
        onChooseTypedSource: vi.fn(),
        onBatchCreated: vi.fn(),
        onClose: vi.fn(),
        onSaved: vi.fn(),
      }),
    );
    expect(markup).toMatch(/data-f="addgo"[^>]* disabled=""/);
    expect(markup).toMatch(/disabled=""[^>]*>Bulk add</);
    for (const kind of ["link", "file", "typed", "pdf"] as const)
      expect(
        liftedAddSourceValues({
          id: "F1280",
          kind,
          compact: false,
          web: true,
          canWrite: false,
          busy: false,
          canChooseFile: false,
          url: "https://example.org/source",
          why: "",
          whyOver: false,
          typedKind: "article",
          source: { ...emptyOfflineDraft(), title: "A title" },
          quote: { ...emptyTypedQuoteDraft(), text: "A quote" },
          locationKind: "Page",
          desktopNote: "",
          files: [],
          selectedFileId: null,
          ready: true,
          onKind: vi.fn(),
          onTypedKind: vi.fn(),
          onUrl: vi.fn(),
          onWhy: vi.fn(),
          onSourceField: vi.fn(),
          onQuoteField: vi.fn(),
          onLocationKind: vi.fn(),
          onFile: vi.fn(),
          onOpenDesktop: vi.fn(),
          onClose: vi.fn(),
          onSubmit: vi.fn(),
        }).addOff,
      ).toBe(true);
  });

  it("routes a pasted link by what it is, and plain words to YouTube search", () => {
    expect(linkAction("https://youtu.be/M7lc1UVf-VE")).toBe("youtube");
    expect(linkAction("M7lc1UVf-VE")).toBe("youtube");
    expect(linkAction("https://example.org/story")).toBe("web");
    expect(linkAction("northfieldledger.example/2026/11/cooling")).toBe("web");
    expect(linkAction("https://example.org/map.PNG?size=2")).toBe("image");
    expect(linkAction("https://example.org/a/interview.m4a")).toBe("audio-url");
    expect(linkAction("  cooling centers  ")).toBe("search");
    expect(linkAction("heat")).toBe("search");
    expect(linkAction("immigration")).toBe("search");
    expect(linkAction("environment")).toBe("search");
    expect(linkAction("https://youtu.be/environment")).toBe("youtube");
    expect(linkAction("")).toBe("search");
  });

  it("searches for eleven-character words but still opens a bare video ID", () => {
    for (const words of [
      "immigration",
      "Immigration",
      "IMMIGRATION",
      "real-estate",
      "10-year-old",
      "climate2024",
      "McCarthyism",
    ]) {
      expect(words).toHaveLength(11);
      expect(linkAction(words)).toBe("search");
      expect(linkAction(`https://youtu.be/${words}`)).toBe("youtube");
    }
    // Letters alone do not make a word: about one ID in ten has no digit.
    for (const id of [
      "qZrTbXkWvPd",
      "dQbKfWgXcQa",
      "M7lc1UVf-VE",
      "_aB-cD3eF4g",
    ])
      expect(linkAction(id)).toBe("youtube");
  });

  it.each([
    [
      "example.org/news/cooling-centers",
      "web",
      "https://example.org/news/cooling-centers",
    ],
    [
      "  example.org/map.PNG?size=2#part  ",
      "image",
      "https://example.org/map.PNG?size=2#part",
    ],
    [
      "example.org/a/interview.m4a?download=1",
      "audio-url",
      "https://example.org/a/interview.m4a?download=1",
    ],
    [
      "example.org/report.PDF?download=1",
      "pdf",
      "https://example.org/report.PDF?download=1",
    ],
    ["http://example.org/news", "web", "http://example.org/news"],
    [
      "https://Example.org/map.png?x=%2F#A",
      "image",
      "https://Example.org/map.png?x=%2F#A",
    ],
    [
      "http://example.org/audio.m4a",
      "audio-url",
      "http://example.org/audio.m4a",
    ],
    ["M7lc1UVf-VE", "youtube", "M7lc1UVf-VE"],
    ["https://youtu.be/M7lc1UVf-VE", "youtube", "https://youtu.be/M7lc1UVf-VE"],
  ] as const)(
    "hands off %s as %s without losing the scheme",
    (text, action, expected) => {
      expect(linkAction(text)).toBe(action);
      const launch = vi.fn();
      dispatchAddAction(
        true,
        false,
        action,
        launch,
        linkHandoffUrl(action, text),
      );
      expect(launch.mock.calls).toEqual([[action, expected]]);
    },
  );

  it("leaves unrelated actions and malformed candidates unchanged", () => {
    expect(linkHandoffUrl("file", " example.org/a.png ")).toBe(
      "example.org/a.png",
    );
    expect(linkHandoffUrl("quote", "example.org/story")).toBe(
      "example.org/story",
    );
    expect(linkHandoffUrl("web", "two words")).toBe("two words");
    expect(linkHandoffUrl("web", "not-a-host")).toBe("not-a-host");
    expect(linkHandoffUrl("web", "ftp://example.org/story")).toBe(
      "ftp://example.org/story",
    );
    expect(linkHandoffUrl("web", "user:fixture@example.org/story")).toBe(
      "user:fixture@example.org/story",
    );
    expect(linkHandoffUrl("web", "//example.org/story")).toBe(
      "//example.org/story",
    );
  });

  it("hands off URLs accepted by the unchanged intake contracts", () => {
    const web = "example.org/news/cooling-centers";
    const image = "example.org/map.png";
    const audio = "example.org/a.m4a";
    const fields = { title: "Fixture", idempotencyKey: "fixture-375" };
    expect(
      ImportWebPageRequestSchema.safeParse({ mode: "public_url", url: web })
        .success,
    ).toBe(false);
    expect(
      ImportWebPageRequestSchema.safeParse({
        mode: "public_url",
        url: linkHandoffUrl("web", web),
      }).success,
    ).toBe(true);
    expect(
      StillUrlImportSchema.safeParse({ ...fields, url: image }).success,
    ).toBe(false);
    expect(
      StillUrlImportSchema.safeParse({
        ...fields,
        url: linkHandoffUrl("image", image),
      }).success,
    ).toBe(true);
    expect(
      AudioUrlImportSchema.safeParse({ ...fields, url: audio }).success,
    ).toBe(false);
    expect(
      AudioUrlImportSchema.safeParse({
        ...fields,
        url: linkHandoffUrl("audio-url", audio),
      }).success,
    ).toBe(true);
  });

  it("routes actual explicit branch actions only for writable, idle sessions", () => {
    const actions: AddAction[] = [
      "web",
      "youtube",
      "image",
      "audio-url",
      "file",
      "quote",
      "pdf",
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

  it.each([true, false])(
    "does not launch the file action on opening (native capability=%s)",
    (canChooseFile) => {
      const launch = vi.fn();
      const markup = renderToStaticMarkup(
        createElement(AddSourceActions, {
          kind: "file",
          canWrite: true,
          busy: true,
          pilot: false,
          canChooseFile,
          launch,
        }),
      );
      expect(markup).toContain(
        canChooseFile ? "File from this Mac" : "File copy or preview",
      );
      expect(markup).toContain('disabled=""');
      expect(launch).not.toHaveBeenCalled();
      dispatchAddAction(true, true, "file", launch);
      expect(launch).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])(
    "the File panel without a Mac picker (VERA Web=%s) keeps copies and previews",
    (web) => {
      const launch = vi.fn();
      const openDesktop = vi.fn();
      const markup = renderToStaticMarkup(
        createElement(AddFileWebPanel, {
          web,
          canWrite: true,
          busy: false,
          launch,
          onOpenDesktop: openDesktop,
        }),
      );
      expect(markup).toContain(">File copy or preview</button>");
      expect(markup).not.toContain("File from this Mac");
      expect(launch).not.toHaveBeenCalled();
      expect(openDesktop).not.toHaveBeenCalled();
      if (web) {
        // The design's own words replace the pilot sentence.
        expect(markup).toContain(
          '<div data-f="add-file-web" style="display:grid;gap:8px;padding:10px 12px;border:1px dashed #6b98b5;border-radius:7px">',
        );
        expect(markup).toContain(
          "Files from your computer are added in VERA Desktop, which keeps the original on that Mac. VERA Web can’t read local files.",
        );
        expect(markup).toContain(
          '<button type="button" data-f="add-open-desktop"',
        );
        expect(markup).not.toContain("unavailable in the pilot");
        expect(markup).not.toContain("(simulated)");
        expect(markup).not.toContain("Open Research desktop");
      } else {
        // Desktop without the picker: no claim that this is VERA Web.
        expect(markup).not.toContain("Open in Desktop");
        expect(markup).toContain(
          "Open Research desktop to register an original by reference",
        );
      }
    },
  );

  it("writes a real offline source then an exact quote; reuses source for another quote", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(source))
      .mockResolvedValueOnce(Response.json(item))
      .mockImplementation(async (path) =>
        Response.json(path.endsWith("/sources") ? source : item),
      );
    const input = options(request);
    await expect(saveAddTyped(input)).resolves.toMatchObject({
      id: itemId,
      sourceId,
      projectId,
      version: 1,
      content: { text: item.content.text },
    });
    expect(input.onSource).toHaveBeenCalledExactlyOnceWith(sourceId);
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/sources`,
      `/api/projects/${projectId}/items`,
    ]);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toEqual({
      kind: "offline",
      idempotencyKey: "source-intent-1",
      details: { subtype: "book", entry: "typed", notes: "Why it matters" },
      bibliography: {
        title: { value: "A real book", state: "confirmed" },
        authors: { value: ["Book author"], state: "confirmed" },
      },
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
    expect(request).toHaveBeenCalledTimes(3);
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual({
      ...JSON.parse(String(request.mock.calls[1]?.[1]?.body)),
      idempotencyKey: "quote-intent-2",
    });
  });

  it("refuses writes without permission or after cancellation; validates both bodies before any POST", async () => {
    const request = vi.fn<ResearchRequest>(async (path) =>
      Response.json(path.endsWith("/sources") ? source : item),
    );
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

  it("does not return a late quote receipt after cancellation", async () => {
    const abort = new AbortController();
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(source))
      .mockImplementationOnce(async () => {
        abort.abort();
        return Response.json(item);
      });
    await expect(
      saveAddTyped({ ...options(request), signal: abort.signal }),
    ).resolves.toBeUndefined();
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
    const original = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(original.details).toEqual({
      subtype: "book",
      entry: "typed",
      notes: "Why it matters",
    });
    const attemptedQuote = JSON.parse(String(request.mock.calls[1]?.[1]?.body));
    request.mockResolvedValueOnce(Response.json(item));
    await expect(
      saveAddTyped({ ...input, existingSourceId: sourceId }),
    ).resolves.toMatchObject({ id: itemId, sourceId });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/sources`,
      `/api/projects/${projectId}/items`,
      `/api/projects/${projectId}/items`,
    ]);
    expect(JSON.parse(String(request.mock.calls[2]?.[1]?.body))).toEqual(
      attemptedQuote,
    );
    expect(input.onSource).toHaveBeenCalledTimes(1);
  });
});

it("resolves the single admitted source ID and canonical video before attaching a note", async () => {
  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  const batch = {
    batch: { id: itemId, projectId },
    items: [
      {
        batchId: itemId,
        inputIndex: 0,
        input: url,
        status: "ready",
        catalogVideoId: sourceId,
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: url,
      },
    ],
  } as unknown as CreateTranscriptionBatchResponse;
  expect(verifyAdmittedYouTubeIdentity(projectId, url, batch)).toEqual({
    projectId,
    sourceId,
    videoId: "M7lc1UVf-VE",
    canonicalUrl: url,
  });
  for (const bad of [
    { youtubeVideoId: "dQw4w9WgXcQ" },
    { canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" },
    { input: "dQw4w9WgXcQ" },
    {
      sourceIdentity: {
        schemaVersion: 1,
        provider: "other",
        providerMediaId: "M7lc1UVf-VE",
        canonicalUrl: url,
      },
    },
    {
      sourceIdentity: {
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId: "dQw4w9WgXcQ",
        canonicalUrl: url,
      },
    },
    {
      sourceIdentity: {
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId: "M7lc1UVf-VE",
        canonicalUrl: "https://youtu.be/M7lc1UVf-VE",
      },
    },
    { status: "metadata-failed" },
    { catalogVideoId: undefined },
    { batchId: otherProject },
    { inputIndex: 1 },
  ]) {
    expect(() =>
      verifyAdmittedYouTubeIdentity(projectId, url, {
        ...batch,
        items: [{ ...batch.items[0]!, ...bad }],
      } as CreateTranscriptionBatchResponse),
    ).toThrow();
  }
  expect(() =>
    verifyAdmittedYouTubeIdentity(projectId, url, {
      ...batch,
      captureReceipt: { sourceId: otherProject },
    } as CreateTranscriptionBatchResponse),
  ).toThrow();
  expect(() =>
    verifyAdmittedYouTubeIdentity(projectId, url, {
      ...batch,
      items: [],
    }),
  ).toThrow();
  const video = {
    ...source,
    kind: "youtube",
    providerMediaId: "M7lc1UVf-VE",
    details: {},
  };
  const request = vi.fn(async (..._args: unknown[]) => Response.json(video));
  expect(
    (
      await resolveAddedVideo(
        request,
        projectId,
        url,
        batch,
        new AbortController().signal,
      )
    ).id,
  ).toBe(sourceId);
  expect(request.mock.calls[0]?.[0]).toContain("/sources/" + sourceId);
  await expect(
    resolveAddedVideo(
      request,
      otherProject,
      url,
      batch,
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  await expect(
    resolveAddedVideo(
      request,
      projectId,
      url,
      { ...batch, items: [...batch.items, ...batch.items] },
      new AbortController().signal,
    ),
  ).rejects.toThrow();
  await expect(
    resolveAddedVideo(
      request,
      projectId,
      url,
      {
        ...batch,
        items: [
          {
            ...batch.items[0]!,
            sourceIdentity: {
              schemaVersion: 1,
              provider: "youtube",
              providerMediaId: "dQw4w9WgXcQ",
              canonicalUrl: url,
            },
          },
        ],
      },
      new AbortController().signal,
    ),
  ).rejects.toThrow("The admitted video could not be verified");
  expect(request).toHaveBeenCalledTimes(1);
  const controller = new AbortController();
  const late = vi.fn(async () => {
    controller.abort();
    return Response.json(video);
  });
  await expect(
    resolveAddedVideo(late, projectId, url, batch, controller.signal),
  ).rejects.toThrow();
  expect(late).toHaveBeenCalledTimes(1);
});

it("opens only an explicitly submitted single direct video", () => {
  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  expect(admittedSingleVideoInput(true, ["M7lc1UVf-VE"])).toBe(url);
  expect(admittedSingleVideoInput(false, [url])).toBeUndefined();
  expect(admittedSingleVideoInput(true, [url, "dQw4w9WgXcQ"])).toBeUndefined();
  expect(admittedSingleVideoInput(true, [])).toBeUndefined();
  expect(() =>
    admittedSingleVideoInput(true, ["https://example.org/"]),
  ).toThrow();
});

describe("direct Link admission and recovery", () => {
  const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
  const video = {
    ...source,
    kind: "youtube",
    providerMediaId: "M7lc1UVf-VE",
    details: {},
  };
  const at = "2026-12-20T00:00:00.000Z";
  const receipt = {
    batch: {
      ...BatchOptionsSchema.parse({}),
      id: itemId,
      projectId,
      name: "Immediate review",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
      dispatchStatus: "active",
      createdBy: otherProject,
      createdAt: at,
      updatedAt: at,
      version: 1,
    },
    items: [
      {
        id: itemId,
        batchId: itemId,
        inputIndex: 0,
        input: url,
        status: "ready",
        processingNeed: "transcription",
        youtubeVideoId: "M7lc1UVf-VE",
        canonicalUrl: url,
        catalogVideoId: sourceId,
        state: "queued",
        reviewStatus: "unreviewed",
        attempt: 0,
        version: 1,
        createdAt: at,
        updatedAt: at,
      },
    ],
    summary: {
      total: 1,
      ready: 1,
      existingTranscripts: 0,
      duplicates: 0,
      unsupported: 0,
      metadataFailed: 0,
    },
    progress: {
      total: 1,
      queued: 1,
      active: 0,
      readyForReview: 0,
      blocked: 0,
      failed: 0,
      retryableFailed: 0,
      canceled: 0,
      unreviewed: 1,
      reviewing: 0,
      reviewed: 0,
      skipped: 0,
    },
  };
  function direct(request: ResearchRequest) {
    const singleAdmission: Parameters<
      typeof openSingleYouTube
    >[0]["singleAdmission"] = { current: undefined };
    return {
      request,
      projectId,
      url,
      why: "",
      policy: undefined,
      singleAdmission,
      signal: new AbortController().signal,
      onBatchCreated: vi.fn(),
    };
  }
  it("opens an existing source without a write, and preserves the reviewed fallback", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([video]))
      .mockResolvedValueOnce(Response.json([]));
    await expect(openSingleYouTube(direct(request))).resolves.toMatchObject({
      kind: "source",
      source: { id: sourceId },
    });
    expect(request).toHaveBeenCalledTimes(1);
    await expect(
      openSingleYouTube({
        ...direct(request),
        why: "Why",
        policy: {
          transcriptionExecutionPolicy: {
            schemaVersion: 1,
            execution: "cloud",
            providerId: "openai",
            fallback: "local",
          },
        },
      }),
    ).resolves.toEqual({ kind: "review", url, note: "Why" });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every(([, init]) => !init?.method)).toBe(true);
  });
  it("hands off the admitted identity without waiting for any source read or Why write", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(receipt));
    const input = direct(request);
    await expect(openSingleYouTube(input)).resolves.toEqual({
      kind: "source",
      identity: {
        projectId,
        sourceId,
        videoId: "M7lc1UVf-VE",
        canonicalUrl: url,
      },
      pending: undefined,
    });
    expect(request).toHaveBeenCalledTimes(2);
    expect(input.onBatchCreated).toHaveBeenCalledTimes(1);
    await expect(openSingleYouTube(input)).resolves.toMatchObject({
      kind: "source",
      identity: { sourceId },
    });
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("keeps a known admission and retries only the exact source read for a nonempty Why", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }))
      .mockResolvedValueOnce(Response.json(video))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const input = { ...direct(request), why: "Keep this draft" };
    await expect(openSingleYouTube(input)).rejects.toThrow();
    expect(input.singleAdmission.current?.receipt).toBeDefined();
    await expect(
      openSingleYouTube({ ...input, projectId: otherProject }),
    ).rejects.toThrow(/another project/);
    const otherRequest = vi.fn<ResearchRequest>();
    await expect(
      openSingleYouTube({ ...input, request: otherRequest }),
    ).rejects.toThrow(/another project or session/);
    expect(otherRequest).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(3);
    await expect(openSingleYouTube(input)).resolves.toMatchObject({
      kind: "source",
      source: { id: sourceId },
      identity: { projectId, sourceId },
      pending: { draft: "Keep this draft" },
    });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/sources/youtube-lookup?videoId=M7lc1UVf-VE`,
      `/api/projects/${projectId}/transcription-batches`,
      `/api/projects/${projectId}/sources/${sourceId}`,
      `/api/projects/${projectId}/sources/${sourceId}`,
      `/api/projects/${projectId}/sources/${sourceId}/reason`,
    ]);
    expect(input.onBatchCreated).toHaveBeenCalledTimes(1);
  });
  it("reconciles an uncertain admission without repeating POST even on a miss", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockRejectedValueOnce(new Error("lost receipt"))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([video]));
    const input = direct(request);
    await expect(openSingleYouTube(input)).rejects.toThrow("lost receipt");
    await expect(openSingleYouTube(input)).rejects.toThrow("unconfirmed");
    await expect(openSingleYouTube(input)).resolves.toMatchObject({
      kind: "source",
      source: { id: sourceId },
    });
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
    expect(input.onBatchCreated).not.toHaveBeenCalled();
  });
  it("never opens or bumps after a late admitted response from a closed scope", async () => {
    const controller = new AbortController();
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockImplementationOnce(async () => {
        controller.abort();
        return Response.json(receipt);
      });
    const input = { ...direct(request), signal: controller.signal };
    await expect(openSingleYouTube(input)).rejects.toThrow();
    expect(input.onBatchCreated).not.toHaveBeenCalled();
    expect(input.singleAdmission.current?.receipt).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  });
  const typedRefusal = {
    error: {
      code: "direct_youtube_metadata_unavailable",
      message: "Video details are unavailable.",
      retryable: false,
    },
  };
  it("opens a source added by a teammate after the first metadata refusal", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(typedRefusal, { status: 422 }))
      .mockImplementation(async (_path, init) =>
        init?.method === "POST"
          ? Response.json(typedRefusal, { status: 422 })
          : Response.json([video]),
      );
    const input = direct(request);
    await expect(openSingleYouTube(input)).resolves.toMatchObject({
      kind: "source",
      source: { id: sourceId },
    });
    const lookup = `/api/projects/${projectId}/sources/youtube-lookup?videoId=M7lc1UVf-VE`;
    expect(
      request.mock.calls.map(([path, init]) => [path, init?.method]),
    ).toEqual([
      [lookup, undefined],
      [`/api/projects/${projectId}/transcription-batches`, "POST"],
      [lookup, undefined],
    ]);
    expect(input.singleAdmission.current).toBeUndefined();
    expect(input.onBatchCreated).not.toHaveBeenCalled();
  });
  it("automatically retries a typed metadata refusal with the original Why", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(typedRefusal, { status: 422 }))
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(receipt))
      .mockResolvedValueOnce(Response.json(video))
      .mockResolvedValueOnce(Response.json({}, { status: 503 }));
    const input = { ...direct(request), why: "Keep this draft" };
    await expect(openSingleYouTube(input)).resolves.toMatchObject({
      kind: "source",
      identity: { sourceId },
      pending: { draft: "Keep this draft" },
    });
    expect(input.onBatchCreated).toHaveBeenCalledTimes(1);
    const posts = request.mock.calls.filter(
      ([, init]) => init?.method === "POST",
    );
    expect(posts).toHaveLength(2);
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      expect.objectContaining({ directAdd: true, inputs: [url] }),
      expect.objectContaining({ directAdd: true, inputs: [url] }),
    ]);
    expect(request.mock.calls.at(-1)?.[0]).toBe(
      `/api/projects/${projectId}/sources/${sourceId}/reason`,
    );
  });
  it("shows the YouTube error after two typed metadata refusals", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockImplementation(async (_path, init) =>
        init?.method === "POST"
          ? Response.json(typedRefusal, { status: 422 })
          : Response.json([]),
      );
    const input = direct(request);
    await expect(openSingleYouTube(input)).rejects.toThrow(
      "YouTube did not return this video. Try again. If it keeps happening, check the link.",
    );
    expect(input.singleAdmission.current).toBeUndefined();
    expect(input.onBatchCreated).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([, init]) => init?.method)).toEqual([
      undefined,
      "POST",
      undefined,
      "POST",
    ]);
  });
  it("does not retry a legacy successful receipt containing a failed item", async () => {
    const { catalogVideoId: _none, ...item } = receipt.items[0]!;
    const failedReceipt = {
      ...receipt,
      items: [
        {
          ...item,
          status: "metadata-failed",
          processingNeed: "none",
          error: {
            code: "metadata_lookup_failed",
            message: "Video metadata could not be resolved.",
          },
        },
      ],
    };
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(failedReceipt, { status: 201 }))
      .mockResolvedValueOnce(Response.json([]));
    const input = direct(request);
    await expect(openSingleYouTube(input)).rejects.toBeInstanceOf(
      ResearchScopeError,
    );
    expect(input.singleAdmission.current).toBeDefined();
    expect(input.singleAdmission.current?.receipt).toBeUndefined();
    await expect(openSingleYouTube(input)).rejects.toThrow("unconfirmed");
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(1);
    expect(input.onBatchCreated).not.toHaveBeenCalled();
  });
  it.each([
    [422, { error: { ...typedRefusal.error, code: "metadata_lookup_failed" } }],
    [422, { error: { code: typedRefusal.error.code } }],
    [503, typedRefusal],
  ] as const)(
    "keeps uncertain admission for other refusal (%s, %#)",
    async (status, payload) => {
      const request = vi
        .fn<ResearchRequest>()
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json(payload, { status }))
        .mockResolvedValueOnce(Response.json([]));
      const input = direct(request);
      await expect(openSingleYouTube(input)).rejects.not.toThrow(
        "YouTube did not return this video",
      );
      expect(input.singleAdmission.current).toBeDefined();
      expect(input.singleAdmission.current?.receipt).toBeUndefined();
      await expect(openSingleYouTube(input)).rejects.toThrow("unconfirmed");
      expect(
        request.mock.calls.filter(([, init]) => init?.method === "POST"),
      ).toHaveLength(1);
      expect(input.onBatchCreated).not.toHaveBeenCalled();
    },
  );
  it("does not clear the latch on a typed refusal arriving after cancellation", async () => {
    const controller = new AbortController();
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockImplementationOnce(async () => {
        controller.abort();
        return Response.json(typedRefusal, { status: 422 });
      });
    const input = { ...direct(request), signal: controller.signal };
    await expect(openSingleYouTube(input)).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(input.singleAdmission.current).toBeDefined();
    expect(input.singleAdmission.current?.receipt).toBeUndefined();
    expect(input.onBatchCreated).not.toHaveBeenCalled();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("allows an explicit retry only after a typed atomic quota refusal", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json(
          {
            error: {
              code: "transcription_queue_limit",
              message: "Queue full",
              retryable: true,
            },
          },
          { status: 429 },
        ),
      )
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json(receipt));
    const input = direct(request);
    await expect(openSingleYouTube(input)).rejects.toThrow("Queue full");
    expect(input.singleAdmission.current).toBeUndefined();
    await expect(openSingleYouTube(input)).resolves.toMatchObject({
      kind: "source",
      identity: { sourceId },
    });
    expect(
      request.mock.calls.filter(([, init]) => init?.method === "POST"),
    ).toHaveLength(2);
  });
});

describe("search-origin Check and add", () => {
  it("renders a named group and Back, with no editable bulk inputs, CSV, or expanded options", () => {
    const request = vi.fn<ResearchRequest>();
    const markup = renderToStaticMarkup(
      createElement(SourceBulkIntakePanel, {
        request,
        projectId,
        canWrite: true,
        initialInputs: "https://www.youtube.com/watch?v=abcdefghijk",
        searchOrigin: { query: "heat", picks: [], onBack: vi.fn() },
        onClose: vi.fn(),
        onCreated: vi.fn(),
      }),
    );
    expect(markup).toContain("Check and add");
    expect(markup).toContain("Back to search");
    expect(markup).toContain('value="YouTube: heat"');
    expect(markup).toContain('aria-expanded="false"');
    expect(markup).not.toContain("Import CSV");
    expect(markup).not.toContain("YouTube URLs or video IDs");
    expect(markup).not.toContain("Estimated cost");
    expect(request).not.toHaveBeenCalled();
  });
});

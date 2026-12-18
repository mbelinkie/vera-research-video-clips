import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import type { ResearchRequest } from "./research-library-data.ts";
import type { QuoteItem } from "./typed-quote-model.ts";
import {
  saveTypeQuote,
  saveTypeQuoteWithPicture,
  type TypeQuoteContinuation,
} from "./type-quote-panel.tsx";
import { LiftedTypeQuotePanel } from "./lifted/type-quote-panel.generated.tsx";
import { uploadPicture } from "./typed-quote-pictures.tsx";
import {
  addAnotherReceipt,
  emptyTypeQuote,
  nextQuoteReceipt,
  nextTypeQuoteDraft,
  typeQuotePanelValues,
  typeQuoteRequestDraft,
  type TypeQuoteDraft,
} from "./lifted/type-quote-panel-values.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee3f";
const userId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const source = LibrarySourceSchema.parse({
  id: sourceId,
  projectId,
  kind: "offline",
  addedBy: userId,
  bibliography: {
    title: { value: "The Ledger" },
    publication: { value: "Metro Weekly" },
    date: { value: "2026-11-20" },
  },
  details: { subtype: "print_article" },
  version: 1,
});
const item = LibraryItemSchema.parse({
  id: itemId,
  projectId,
  sourceId,
  kind: "quote",
  createdBy: userId,
  createdAt: "2026-11-19T12:00:00.000Z",
  updatedAt: "2026-11-19T12:00:00.000Z",
  version: 1,
  notes: "",
  topics: [],
  content: { text: "  Exact\nquote ", location: "Section: Metro" },
}) as QuoteItem;

function values(draft: TypeQuoteDraft, extra: { busy?: boolean } = {}) {
  const handlers = { onDraft: vi.fn(), onSave: vi.fn(), onClose: vi.fn() };
  return {
    handlers,
    props: typeQuotePanelValues({
      source,
      draft,
      busy: extra.busy ?? false,
      canWrite: true,
      currentUserId: userId,
      ...handlers,
    }),
  };
}

describe("Type a quote panel (RS-DF-16)", () => {
  it("renders the design's panel with the source and an open receipt", () => {
    const markup = renderToStaticMarkup(
      createElement(
        LiftedTypeQuotePanel,
        values(
          emptyTypeQuote("Source added with your quote. Type the next quote."),
        ).props,
      ),
    );
    expect(markup).toContain('data-f="tq"');
    expect(markup).toContain("Type a quote");
    expect(markup).toContain("The Ledger");
    expect(markup).toContain("Metro Weekly · 2026-11-20 · typed by you");
    expect(markup).toContain('role="status" data-f="tq-receipt"');
    expect(markup).toContain(
      "Source added with your quote. Type the next quote.",
    );
  });

  it("disables Save until there is text; Save, Save and add another and Cancel call through", () => {
    const empty = values(emptyTypeQuote());
    expect(empty.props.tqOff).toBe(true);
    const filled = values({ ...emptyTypeQuote(), text: "  " });
    expect(filled.props.tqOff).toBe(true);
    const ready = values({ ...emptyTypeQuote(), text: "Q" });
    expect(ready.props.tqOff).toBe(false);
    ready.props.tqSave?.({} as never);
    ready.props.tqSaveMore?.({} as never);
    ready.props.tqClose?.({} as never);
    expect(ready.handlers.onSave.mock.calls).toEqual([[false], [true]]);
    expect(ready.handlers.onClose).toHaveBeenCalledOnce();
    expect(
      values({ ...emptyTypeQuote(), text: "Q" }, { busy: true }).props.tqOff,
    ).toBe(true);
  });

  it("typing the quote clears the invalid state and the receipt", () => {
    const draft = { ...emptyTypeQuote("Old receipt"), bad: true };
    const { props, handlers } = values(draft);
    expect(props.tqTextBad).toBe("true");
    expect(props.tqTextHelp).toBe("Type the quote before saving.");
    props.tqSet.text?.({ target: { value: "New" } } as never);
    expect(handlers.onDraft).toHaveBeenCalledWith({
      ...draft,
      text: "New",
      bad: false,
      receipt: "",
    });
  });

  it("maps the draft to an exact quote request", () => {
    expect(
      typeQuoteRequestDraft({
        ...emptyTypeQuote(),
        text: "  Exact\nquote ",
        who: "Ana",
        locKind: "Section",
        loc: "Metro",
        topics: "Street trees, , Council",
      }),
    ).toMatchObject({
      text: "  Exact\nquote ",
      speaker: "Ana",
      page: "Section: Metro",
      topics: ["Street trees", "Council"],
    });
  });

  it("saves to the open source with the intent key; refuses without write access", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(item));
    const draft = { ...emptyTypeQuote(), text: "  Exact\nquote " };
    await expect(
      saveTypeQuote({
        request,
        source,
        canWrite: true,
        draft,
        quoteKey: "quote-intent-1",
        signal: new AbortController().signal,
      }),
    ).resolves.toMatchObject({ id: itemId, sourceId });
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0]?.[0]).toBe(`/api/projects/${projectId}/items`);
    expect(JSON.parse(String(request.mock.calls[0]?.[1]?.body))).toMatchObject({
      kind: "quote",
      sourceId,
      idempotencyKey: "quote-intent-1",
      content: { text: "  Exact\nquote " },
    });
    request.mockClear();
    await expect(
      saveTypeQuote({
        request,
        source,
        canWrite: false,
        draft,
        quoteKey: "quote-intent-2",
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("saves successive quotes to the same source with distinct intents and current receipts", async () => {
    const second = {
      ...item,
      id: "019fbb95-cd76-7920-93fa-e23ba755ee43",
      content: { text: "Second", location: "Section: Next" },
    };
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(item))
      .mockResolvedValueOnce(Response.json(second));
    const firstDraft = {
      ...emptyTypeQuote(),
      text: item.content.text,
      locKind: "Section" as const,
      loc: "Metro",
      topics: "Trees",
    };
    const signal = new AbortController().signal;
    const first = await saveTypeQuote({
      request,
      source,
      canWrite: true,
      draft: firstDraft,
      quoteKey: "first-intent",
      signal,
    });
    expect(first).toEqual(item);
    if (!first) throw new Error("Expected first quote");
    const next = nextTypeQuoteDraft(source, first, firstDraft);
    const result = await saveTypeQuote({
      request,
      source,
      canWrite: true,
      draft: { ...next, text: "Second", loc: "Next" },
      quoteKey: "second-intent",
      signal,
    });
    expect(result).toEqual(second);
    if (!result) throw new Error("Expected second quote");
    expect(nextTypeQuoteDraft(source, result, next).receipt).toBe(
      "Logged your quote to “The Ledger”, Section: Next. Type the next quote.",
    );
    expect(
      request.mock.calls.map(([url, init]) => [
        url,
        init?.method,
        JSON.parse(String(init?.body)),
      ]),
    ).toEqual([
      [
        `/api/projects/${projectId}/items`,
        "POST",
        {
          sourceId,
          kind: "quote",
          idempotencyKey: "first-intent",
          content: { text: item.content.text, location: "Section: Metro" },
          topics: ["Trees"],
          notes: "",
        },
      ],
      [
        `/api/projects/${projectId}/items`,
        "POST",
        {
          sourceId,
          kind: "quote",
          idempotencyKey: "second-intent",
          content: { text: "Second", location: "Section: Next" },
          topics: ["Trees"],
          notes: "",
        },
      ],
    ]);
  });

  it("refuses blank quote data or an already-aborted save without posting", async () => {
    const request = vi.fn<ResearchRequest>();
    const controller = new AbortController();
    const args = {
      request,
      source,
      canWrite: true,
      quoteKey: "intent",
      signal: controller.signal,
    };
    await expect(
      saveTypeQuote({ ...args, draft: { ...emptyTypeQuote(), text: "   " } }),
    ).rejects.toThrow();
    controller.abort();
    await expect(
      saveTypeQuote({ ...args, draft: { ...emptyTypeQuote(), text: "Quote" } }),
    ).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });

  it("retains the exact saved receipt across picture failure and retries only the picture", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(item));
    const file = new File(["image"], "page.png", { type: "image/png" });
    const upload = vi
      .fn()
      .mockRejectedValueOnce(new Error("upload failed"))
      .mockResolvedValueOnce(undefined);
    let pending: TypeQuoteContinuation | undefined;
    const onPersisted = vi.fn((receipt: TypeQuoteContinuation) => {
      pending = receipt;
    });
    const args = {
      request,
      source,
      canWrite: true,
      draft: { ...emptyTypeQuote(), text: "Exact quote" },
      quoteKey: "picture-intent",
      signal: new AbortController().signal,
      file,
      upload,
      onPersisted,
      more: true,
    };
    await expect(saveTypeQuoteWithPicture(args)).rejects.toThrow(
      "upload failed",
    );
    expect(pending).toEqual({ item, more: true });
    expect(onPersisted).toHaveBeenCalledOnce();
    expect(request).toHaveBeenCalledOnce();
    await expect(
      saveTypeQuoteWithPicture({ ...args, pending, more: false }),
    ).resolves.toEqual({ item, more: true });
    expect(request).toHaveBeenCalledOnce();
    expect(onPersisted).toHaveBeenCalledOnce();
    expect(upload.mock.calls).toEqual([
      [
        `/cloud-api/api/projects/${projectId}/library-reference-pictures/quote/${itemId}`,
        file,
        args.signal,
      ],
      [
        `/cloud-api/api/projects/${projectId}/library-reference-pictures/quote/${itemId}`,
        file,
        args.signal,
      ],
    ]);
    await expect(
      saveTypeQuoteWithPicture({ ...args, pending, file: undefined }),
    ).resolves.toEqual({ item, more: true });
    expect(upload).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledOnce();
  });

  it("refuses stale, read-only or aborted continuation and invalid files without writes", async () => {
    const request = vi.fn<ResearchRequest>();
    const upload = vi.fn();
    const onPersisted = vi.fn();
    const controller = new AbortController();
    const args = {
      request,
      source,
      canWrite: true,
      draft: { ...emptyTypeQuote(), text: "Quote" },
      quoteKey: "picture-intent",
      signal: controller.signal,
      file: new File(["image"], "page.png", { type: "image/png" }),
      upload,
      onPersisted,
      more: false,
    };
    await expect(
      saveTypeQuoteWithPicture({
        ...args,
        pending: { item: { ...item, sourceId: projectId }, more: false },
      }),
    ).rejects.toThrow("did not match");
    await expect(
      saveTypeQuoteWithPicture({
        ...args,
        pending: { item, more: false },
        canWrite: false,
      }),
    ).resolves.toBeUndefined();
    await expect(
      saveTypeQuoteWithPicture({
        ...args,
        file: new File(["bad"], "bad.txt", { type: "text/plain" }),
      }),
    ).rejects.toThrow("JPEG");
    controller.abort();
    await expect(
      saveTypeQuoteWithPicture({
        ...args,
        pending: { item, more: false },
      }),
    ).resolves.toBeUndefined();
    expect(request).not.toHaveBeenCalled();
    expect(upload).not.toHaveBeenCalled();
    expect(onPersisted).not.toHaveBeenCalled();
  });

  it("does not attach after the quote save scope is invalidated", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(item));
    const upload = vi.fn();
    const controller = new AbortController();
    const onPersisted = vi.fn(() => controller.abort());
    await expect(
      saveTypeQuoteWithPicture({
        request,
        source,
        canWrite: true,
        draft: { ...emptyTypeQuote(), text: "Quote" },
        quoteKey: "picture-intent",
        signal: controller.signal,
        file: new File(["image"], "page.png", { type: "image/png" }),
        upload,
        onPersisted,
        more: false,
      }),
    ).resolves.toBeUndefined();
    expect(request).toHaveBeenCalledOnce();
    expect(onPersisted).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
  });

  it("does not issue the versioned picture POST after an abort-ignoring revision read", async () => {
    const controller = new AbortController();
    const fetch = vi.fn().mockImplementation(async () => {
      controller.abort();
      return Response.json({ revisionId: "existing" });
    });
    vi.stubGlobal("window", {});
    vi.stubGlobal("fetch", fetch);
    try {
      await expect(
        uploadPicture(
          `/cloud-api/api/projects/${projectId}/library-reference-pictures/quote/${itemId}`,
          new File(["image"], "page.png", { type: "image/png" }),
          { authorization: "fixture" },
          controller.signal,
        ),
      ).rejects.toMatchObject({ name: "AbortError" });
      expect(fetch).toHaveBeenCalledOnce();
      expect(fetch.mock.calls[0]?.[1]?.method).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("writes the design's receipts without a record id", () => {
    expect(addAnotherReceipt(item)).toBe(
      "Source added with your quote, Section: Metro. Type the next quote.",
    );
    expect(nextQuoteReceipt(source, item)).toBe(
      "Logged your quote to “The Ledger”, Section: Metro. Type the next quote.",
    );
    expect(addAnotherReceipt(item)).not.toContain(itemId);
  });
});

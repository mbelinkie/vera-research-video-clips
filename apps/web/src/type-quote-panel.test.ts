import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import type { ResearchRequest } from "./research-library-data.ts";
import type { QuoteItem } from "./typed-quote-model.ts";
import { saveTypeQuote } from "./type-quote-panel.tsx";
import { LiftedTypeQuotePanel } from "./lifted/type-quote-panel.generated.tsx";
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

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  offlineReceiptRead,
  loadOfflineQuotes,
} from "../offline-source-workspace.tsx";
import {
  locateLibraryQuote,
  matchesLibraryQuote,
} from "../library-quote-navigation.ts";
import type { ResearchRequest } from "../research-library-data.ts";
import type { QuoteItem } from "../typed-quote-model.ts";
import { LiftedOfflineSourceQuotes } from "./offline-source-quotes.generated.tsx";
import { LiftedSourceStatus } from "./source-status.generated.tsx";
import {
  offlineQuoteRows,
  offlineQuoteControlReason,
  offlineSourceQuoteValues,
  offlineSourceStatusValues,
  pendingOfflineQuoteFocus,
} from "./offline-source-values.ts";

const expectedDay = (instant: string) =>
  new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short" }).format(
    new Date(instant),
  );

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee3f";
const userId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee40";
const source = LibrarySourceSchema.parse({
  id: sourceId,
  projectId,
  kind: "offline",
  bibliography: {},
  details: { subtype: "book" },
  version: 1,
});
function quote(overrides: Partial<QuoteItem> = {}): QuoteItem {
  const parsed = LibraryItemSchema.parse({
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
    content: { text: "  <script>literal</script>\nExact quote " },
    ...overrides,
  });
  if (parsed.kind !== "quote") throw Error("not a quote");
  return parsed;
}

describe("offline source lifts", () => {
  it.each([
    "book",
    "print_article",
    "interview",
    "letter",
    "document",
    "other",
  ])("uses the no-media status for %s", (subtype) => {
    const s = LibrarySourceSchema.parse({ ...source, details: { subtype } });
    const onType = vi.fn();
    const props = offlineSourceStatusValues(s, true, onType)!;
    expect(props.other.pill).toBe("Typed · no media");
    expect(props.oTyped).toBe(onType);
    expect(
      renderToStaticMarkup(createElement(LiftedSourceStatus, props)),
    ).toContain('data-f="type-quote"');
    const readOnly = offlineSourceStatusValues(s, false, onType)!;
    expect(readOnly.oTyped).toBeUndefined();
    expect(
      renderToStaticMarkup(createElement(LiftedSourceStatus, readOnly)),
    ).not.toContain('data-f="type-quote"');
  });
  it("scopes receipts and list rows, deduplicates with latest versions, and orders by creation", () => {
    const first = quote();
    const second = quote({
      id: crypto.randomUUID(),
      createdAt: "2026-11-20T12:00:00.000Z",
    });
    const newerVersion = quote({ version: 2 });
    const foreign = quote({ sourceId: crypto.randomUUID() });
    const otherProject = quote({ projectId: crypto.randomUUID() });
    expect(
      offlineQuoteRows(
        source,
        [first, foreign, second, otherProject, newerVersion],
        first,
      ),
    ).toEqual([second, newerVersion]);
    expect(offlineQuoteRows(source, [first], newerVersion)).toEqual([
      newerVersion,
    ]);
    expect(offlineQuoteRows(source, [], foreign)).toEqual([]);
    expect(pendingOfflineQuoteFocus(source, second)).toBe(second.id);
    expect(pendingOfflineQuoteFocus(source, foreign)).toBeUndefined();
    expect(pendingOfflineQuoteFocus(source, otherProject)).toBeUndefined();
  });
  it("retires only the same receipt at its version or newer", () => {
    const receipt = quote({ version: 2 });
    expect(offlineReceiptRead(source, [quote()], receipt)).toBe(false);
    expect(
      offlineReceiptRead(
        source,
        [quote({ version: 2, sourceId: crypto.randomUUID() })],
        receipt,
      ),
    ).toBe(false);
    expect(offlineReceiptRead(source, [quote({ version: 3 })], receipt)).toBe(
      true,
    );
    expect(offlineReceiptRead(source, [], receipt)).toBe(false);
  });

  it("reads verified source-scoped quote pages and rejects a foreign receipt", async () => {
    const firstPage = Array.from({ length: 100 }, () =>
      quote({ id: crypto.randomUUID() }),
    );
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(firstPage))
      .mockResolvedValueOnce(Response.json([quote()]));
    const signal = new AbortController().signal;
    expect(await loadOfflineQuotes(request, source, signal)).toHaveLength(101);
    expect(request.mock.calls[0]?.[0]).toContain(
      `kind=quote&sourceId=${sourceId}&limit=100&offset=0`,
    );
    expect(request.mock.calls[1]?.[0]).toContain("offset=100");
    const foreign = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(
        Response.json([quote({ projectId: crypto.randomUUID() })]),
      );
    await expect(loadOfflineQuotes(foreign, source, signal)).rejects.toThrow(
      "selected project or source",
    );
  });

  it("preserves exact text, real identity and location, and distinguishes speaker from catalog author", () => {
    const item = quote({
      content: {
        text: quote().content.text,
        location: "p. 12",
        speaker: "Witness",
        speakerTitle: "Editor",
      },
    });
    const edit = vi.fn(),
      library = vi.fn();
    const props = offlineSourceQuoteValues(source, [item], {
      canWrite: true,
      currentUserId: userId,
      authorName: () => "Catalog member",
      onEdit: edit,
      onLibrary: library,
    });
    const row = props.other.logged[0]!;
    expect(row.text).toBe(item.content.text);
    expect(row.whoText).toBe("— Witness, Editor");
    expect(row.meta).toBe(
      `p. 12 · Catalog member · ${expectedDay(item.createdAt)}`,
    );
    expect(row.id).toBe(item.id);
    expect(row.style).toContain("#806a3f");
    expect(row.edit).toBeDefined();
    expect(row.lib).toBeDefined();
    const markup = renderToStaticMarkup(
      createElement(LiftedOfflineSourceQuotes, props),
    );
    expect(markup).toContain(`data-lq="${item.id}"`);
    expect(markup).toContain("&lt;script&gt;literal&lt;/script&gt;");
    expect(markup).not.toContain("<script>");
    expect(markup).toContain("white-space:pre-wrap");
    expect(markup).toContain("Exact quote ");
  });
  it("shows the viewer's local logged day without changing the persisted instant", () => {
    const instant = "2026-03-08T04:30:00.000Z";
    const item = quote({ createdAt: instant });
    const props = offlineSourceQuoteValues(source, [item], {
      canWrite: false,
    });
    expect(props.other.logged[0]?.meta).toBe(expectedDay(instant));
    expect(item.createdAt).toBe(instant);
  });
  it("allows viewers to navigate to the exact quote but not edit it", () => {
    const item = quote();
    const onLibrary = vi.fn();
    const onEdit = vi.fn();
    const row = offlineSourceQuoteValues(
      source,
      [item, quote({ sourceId: crypto.randomUUID() })],
      {
        canWrite: false,
        onLibrary,
        onEdit,
      },
    ).other.logged[0]!;
    row.lib?.(undefined as never);
    expect(onLibrary).toHaveBeenCalledExactlyOnceWith(item);
    expect(row.edit).toBeUndefined();
    expect(onEdit).not.toHaveBeenCalled();
  });

  it("locates the exact hidden quote on the second page, not a duplicate excerpt", async () => {
    const item = quote({ hidden: true });
    const duplicate = quote({ id: crypto.randomUUID(), hidden: true });
    expect(duplicate.content.text).toBe(item.content.text);
    expect(matchesLibraryQuote(item, duplicate)).toBe(false);
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json({ item, page: 1 }));
    const signal = new AbortController().signal;
    const result = await locateLibraryQuote({ request, item }, signal);
    expect(result).toEqual({ item, hidden: true, page: 1 });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/projects/${item.projectId}/items/${item.id}?locate=true&includePages=true`,
      { signal },
      undefined,
    );
  });

  it("rejects a foreign, stale or missing exact navigation receipt", async () => {
    const item = quote({ version: 2 });
    for (const wrong of [
      quote(),
      quote({ sourceId: crypto.randomUUID(), version: 2 }),
      quote({ projectId: crypto.randomUUID(), version: 2 }),
      quote({ id: crypto.randomUUID(), version: 2 }),
    ]) {
      expect(matchesLibraryQuote(item, wrong)).toBe(false);
      const request = vi
        .fn<ResearchRequest>()
        .mockResolvedValueOnce(Response.json({ item: wrong, page: 0 }));
      await expect(
        locateLibraryQuote({ request, item }, new AbortController().signal),
      ).rejects.toThrow(
        "The Library quote did not match this source or version.",
      );
      expect(request).toHaveBeenCalledTimes(1);
    }
    // A missing quote is now refused by the scoped locator itself. The
    // destination-page membership check is exercised by the R717 browser
    // insert/delete/hide cases, not by this receipt reader.
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json({}, { status: 404 }));
    await expect(
      locateLibraryQuote({ request, item }, new AbortController().signal),
    ).rejects.toMatchObject({ status: 404 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("does not invent missing fields or grant write callbacks", () => {
    const props = offlineSourceQuoteValues(source, [quote()], {
      canWrite: false,
      onEdit: vi.fn(),
    });
    const row = props.other.logged[0]!;
    expect(row.whoText).toBe("No quoted person");
    expect(row.meta).toBe(expectedDay(quote().createdAt));
    expect(row.edit).toBeUndefined();
    expect(row.lib).toBeUndefined();
    expect(row.style).toContain("#262b33");
    expect(
      renderToStaticMarkup(
        createElement(
          LiftedOfflineSourceQuotes,
          offlineSourceQuoteValues(source, [], { canWrite: true }),
        ),
      ),
    ).toBe("");
  });
});

it("refuses quote actions after authoritative read denial; a viewer can still navigate a verified row", () => {
  const onEdit = vi.fn(),
    onLibrary = vi.fn();
  const item = quote();
  const denied = offlineSourceQuoteValues(source, [item], {
    canWrite: true,
    refused: true,
    onEdit,
    onLibrary,
  });
  expect(denied.other.logged[0]?.edit).toBeUndefined();
  expect(denied.other.logged[0]?.lib).toBeUndefined();
  expect(offlineQuoteControlReason(true, true, false)).toContain("access");
  expect(offlineQuoteControlReason(false, false, true)).toContain("Read-only");
  expect(offlineQuoteControlReason(false, false, false)).toBeUndefined();
});

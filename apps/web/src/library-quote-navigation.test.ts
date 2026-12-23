import { LibraryItemSchema } from "@research-video/contracts";
import { expect, it, vi } from "vitest";
import {
  locateLibraryQuote,
  matchesLocatedQuoteDetail,
} from "./library-quote-navigation.ts";
import type { QuoteItem } from "./typed-quote-model.ts";

const quote = LibraryItemSchema.parse({
  id: "019fbd01-1c70-72ea-8dbc-000000000004",
  projectId: "019fbd01-1c70-72ea-8dbc-000000000001",
  sourceId: "019fbd01-1c70-72ea-8dbc-000000000002",
  kind: "quote",
  createdBy: "019fbd01-1c70-72ea-8dbc-000000000005",
  version: 7,
  notes: "",
  topics: [],
  content: { text: "Exact quotation" },
  createdAt: "2026-11-19T12:00:00.000Z",
  updatedAt: "2026-11-19T12:00:00.000Z",
  hidden: false,
}) as QuoteItem;

it.each([2000, 10000])(
  "locates one quote in %i rows with one request",
  async (count) => {
    const page = Math.floor((count - 1) / 30);
    const receipt = { item: { ...quote, version: 8, hidden: true }, page };
    const request = vi.fn(async () => Response.json(receipt));
    const signal = new AbortController().signal;
    expect(await locateLibraryQuote({ request, item: quote }, signal)).toEqual({
      ...receipt,
      hidden: true,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      `/api/projects/${quote.projectId}/items/${quote.id}?locate=true&includePages=true`,
      { signal },
      undefined,
    );
  },
);

it.each([
  { projectId: quote.sourceId },
  { sourceId: quote.projectId },
  { id: quote.sourceId },
  { version: 6 },
  { kind: "clip", content: { startMs: 0, endMs: 1000 } },
])("refuses mismatched item %j", async (patch) => {
  const request = vi.fn(async () =>
    Response.json({ item: { ...quote, ...patch }, page: 0 }),
  );
  await expect(
    locateLibraryQuote({ request, item: quote }, new AbortController().signal),
  ).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([-1, 0.5, 3334, "1", null])("refuses invalid page %s", async (page) => {
  const request = vi.fn(async () => Response.json({ item: quote, page }));
  await expect(
    locateLibraryQuote({ request, item: quote }, new AbortController().signal),
  ).rejects.toThrow();
  expect(request).toHaveBeenCalledTimes(1);
});

it.each([401, 403, 404])("refuses HTTP %i without fallback", async (status) => {
  const request = vi.fn(async () => Response.json({}, { status }));
  await expect(
    locateLibraryQuote({ request, item: quote }, new AbortController().signal),
  ).rejects.toMatchObject({ status });
  expect(request).toHaveBeenCalledTimes(1);
});

it("does not dispatch a pre-aborted receipt request", async () => {
  const controller = new AbortController();
  controller.abort();
  const request = vi.fn(async () => Response.json({ item: quote, page: 0 }));
  await expect(
    locateLibraryQuote({ request, item: quote }, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(request).not.toHaveBeenCalled();
});

it("rejects a receipt returned after cancellation even if transport ignores abort", async () => {
  const controller = new AbortController();
  const request = vi.fn(async () => {
    controller.abort();
    return Response.json({ item: quote, page: 0 });
  });
  await expect(
    locateLibraryQuote({ request, item: quote }, controller.signal),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(request).toHaveBeenCalledTimes(1);
});

it("requires a parallel detail to match the page identity, visibility and minimum version", () => {
  const page = { ...quote, version: 8 };
  expect(matchesLocatedQuoteDetail(page, quote)).toBe(false);
  expect(matchesLocatedQuoteDetail(page, page)).toBe(true);
  expect(matchesLocatedQuoteDetail(page, { ...page, version: 9 })).toBe(true);
  expect(matchesLocatedQuoteDetail(page, { ...page, hidden: true })).toBe(
    false,
  );
  expect(
    matchesLocatedQuoteDetail(page, { ...page, sourceId: quote.projectId }),
  ).toBe(false);
});

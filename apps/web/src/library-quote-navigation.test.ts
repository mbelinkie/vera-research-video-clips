import { LibraryItemSchema } from "@research-video/contracts";
import { expect, it, vi } from "vitest";
import { locateLibraryQuote } from "./library-quote-navigation.ts";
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
  "baseline: downloads all %i items even for the first quote",
  async (count) => {
    const rows = Array.from({ length: count }, (_, i) =>
      i === 0
        ? quote
        : {
            ...quote,
            id: `019fbd01-1c70-72ea-8dbc-${(i + 100).toString().padStart(12, "0")}`,
          },
    );
    const request = vi.fn(async (path: string) => {
      const url = new URL(path, "https://fixture.invalid");
      if (url.pathname.endsWith(quote.id)) return Response.json(quote);
      const offset = Number(url.searchParams.get("offset"));
      const limit = Number(url.searchParams.get("limit"));
      return Response.json(rows.slice(offset, offset + limit));
    });
    expect(
      await locateLibraryQuote(
        { request, item: quote },
        new AbortController().signal,
      ),
    ).toEqual({
      item: quote,
      hidden: false,
      page: 0,
    });
    expect(request).toHaveBeenCalledTimes(count / 100 + 2);
  },
);

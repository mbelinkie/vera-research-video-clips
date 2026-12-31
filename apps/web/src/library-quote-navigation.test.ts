import { LibraryItemSchema } from "@research-video/contracts";
import { expect, it, vi } from "vitest";
import {
  locateLibraryItem,
  locateLibraryNavigation,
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

const clip = LibraryItemSchema.parse({
  ...quote,
  kind: "clip",
  content: { startMs: 0, endMs: 1000, text: "Logged words" },
});
const snapshotRow = (id: string, hidden = false) => ({
  id,
  projectId: clip.projectId,
  sourceId: clip.sourceId,
  version: 1,
  createdBy: clip.createdBy,
  createdAt: clip.createdAt,
  hidden,
});
const numbered = (index: number) =>
  `019fbd01-1c70-72ea-8dbc-${String(1000 + index).padStart(12, "0")}`;
/** Answers a clip's own read and the Library's order, which must count Pages. */
const libraryOf = (item: unknown, rows: unknown[]) =>
  vi.fn(async (path: string) =>
    Response.json(
      path.endsWith("/items/snapshot?includePages=true") ? rows : item,
    ),
  );
const locateClip = (request: ReturnType<typeof libraryOf>) => {
  if (clip.kind !== "clip") throw new Error("Expected a clip");
  return locateLibraryItem(
    { request, item: clip },
    new AbortController().signal,
  );
};

it.each([false, true])(
  "locates a clip on its page among items as hidden as it is (hidden: %s) (#826)",
  async (hidden) => {
    const others = Array.from({ length: 40 }, (_, index) => [
      snapshotRow(numbered(index), hidden),
      snapshotRow(numbered(100 + index), !hidden),
    ]).flat();
    const item = { ...clip, hidden };
    const request = libraryOf(item, [...others, snapshotRow(clip.id, hidden)]);
    expect(await locateClip(request)).toEqual({ item, hidden, page: 1 });
  },
);

it("refuses a clip that is gone, older or another one (#826)", async () => {
  const here = [snapshotRow(clip.id)];
  for (const [item, rows] of [
    [clip, []],
    [{ ...clip, version: 6 }, here],
    [{ ...clip, id: numbered(1) }, here],
    [quote, here],
  ] as const)
    await expect(locateClip(libraryOf(item, [...rows]))).rejects.toThrow();
});

const address = { projectId: quote.projectId, itemId: quote.id };
const locateAddress = (
  request: Parameters<typeof locateLibraryNavigation>[0]["request"],
  signal = new AbortController().signal,
) => locateLibraryNavigation({ request, address }, signal);

it("locates the exact addressed audio in the hidden partition beyond page one (#293)", async () => {
  const audio = LibraryItemSchema.parse({
    ...clip,
    kind: "audio",
    hidden: true,
  });
  const rows = Array.from({ length: 40 }, (_, index) =>
    snapshotRow(numbered(index), true),
  );
  const request = libraryOf(audio, [...rows, snapshotRow(audio.id, true)]);
  expect(await locateAddress(request)).toEqual({
    item: audio,
    hidden: true,
    page: 1,
  });
  expect(
    request.mock.calls.every(([path]) =>
      path.startsWith(`/api/projects/${address.projectId}/items/`),
    ),
  ).toBe(true);
});

it("falls back to the Library for a deleted original, but never for denied access (#293)", async () => {
  for (const status of [401, 403, 503]) {
    await expect(
      locateAddress(async () => Response.json({}, { status })),
    ).rejects.toMatchObject({ status });
  }
  const request = vi.fn(async () => Response.json({}, { status: 404 }));
  expect(await locateAddress(request)).toBeNull();
  expect(request).toHaveBeenCalledTimes(1);
  const deletedDuringLocation = vi
    .fn()
    .mockResolvedValueOnce(Response.json(quote))
    .mockResolvedValueOnce(Response.json({}, { status: 404 }));
  expect(await locateAddress(deletedDuringLocation)).toBeNull();
});

it.each([{ id: numbered(1) }, { projectId: quote.sourceId }])(
  "rejects a different addressed item %j before locating its page",
  async (patch) => {
    const request = vi.fn(async () => Response.json({ ...quote, ...patch }));
    await expect(locateAddress(request)).rejects.toThrow(
      "Library address did not match",
    );
    expect(request).toHaveBeenCalledTimes(1);
  },
);

it("does not locate another page if address read settles after cancellation", async () => {
  const controller = new AbortController();
  const request = vi.fn(async () => {
    controller.abort();
    return Response.json(quote);
  });
  await expect(locateAddress(request, controller.signal)).rejects.toMatchObject(
    { name: "AbortError" },
  );
  expect(request).toHaveBeenCalledTimes(1);
});

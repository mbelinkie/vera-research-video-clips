import { describe, expect, it, vi } from "vitest";
import {
  LibraryItemSchema,
  LibrarySourceSchema,
} from "@research-video/contracts";
import {
  canChangeHidden,
  canEditLibraryQuote,
  currentArticlePersonQuote,
  verifyDiscussionReceipt,
  verifyHiddenReceipt,
} from "./source-action-guards.ts";
import { setSourceHidden } from "./research-library-data.ts";

const scope = { projectId: "p1", canHide: true, active: true, visible: true };
const source = { projectId: "p1" };

describe("source action admission and receipts", () => {
  it("admits only a current authorized idle view", () => {
    expect(canChangeHidden(scope, source, false)).toBe(true);
    expect(canChangeHidden({ ...scope, canHide: false }, source, false)).toBe(
      false,
    );
    expect(canChangeHidden({ ...scope, active: false }, source, false)).toBe(
      false,
    );
    expect(canChangeHidden({ ...scope, visible: false }, source, false)).toBe(
      false,
    );
    expect(canChangeHidden(scope, { projectId: "p2" }, false)).toBe(false);
    expect(canChangeHidden(scope, source, true)).toBe(false);
  });

  it("requires the requested visibility (legacy absence means visible)", () => {
    const hidden = { hidden: true, version: 2 };
    const visible = { hidden: false, version: 3 };
    expect(verifyHiddenReceipt(hidden, true)).toBe(hidden);
    expect(verifyHiddenReceipt(visible, false)).toBe(visible);
    expect(verifyHiddenReceipt({ hidden: undefined }, false)).toEqual({
      hidden: undefined,
    });
    expect(() => verifyHiddenReceipt(hidden, false)).toThrow();
    expect(() => verifyHiddenReceipt(visible, true)).toThrow();
    expect(() => verifyHiddenReceipt({ hidden: undefined }, true)).toThrow();
  });

  it("requires the exact submitted comment id", () => {
    expect(() =>
      verifyDiscussionReceipt("draft", { id: "draft" }),
    ).not.toThrow();
    expect(() => verifyDiscussionReceipt("draft", { id: "other" })).toThrow();
  });

  const id = (n: number) =>
    `019fbd01-1c70-72ea-8dbc-${String(n).padStart(12, "0")}`;
  const original = LibrarySourceSchema.parse({
    id: id(1),
    projectId: id(2),
    kind: "web_page",
    version: 1,
    bibliography: {},
    details: {},
  });
  const saved = { ...original, hidden: true, version: 2 };
  it("admits quote-person correction only for a writable matching source", () => {
    const quote = LibraryItemSchema.parse({
      id: id(3),
      projectId: original.projectId,
      sourceId: original.id,
      kind: "quote",
      content: { text: "Exact words" },
      createdBy: id(4),
      topics: [],
      notes: "",
      version: 1,
      createdAt: "2026-11-19T12:00:00.000Z",
      updatedAt: "2026-11-19T12:00:00.000Z",
    });
    expect(canEditLibraryQuote(true, quote, original)).toBe(true);
    if (quote.kind !== "quote") throw new Error("Expected quote");
    const second = { ...quote, id: id(7), version: 2 };
    expect(
      currentArticlePersonQuote(true, original, [second, quote], quote),
    ).toBe(quote);
    expect(
      currentArticlePersonQuote(true, original, [second, quote], second),
    ).toBe(second);
    expect(
      currentArticlePersonQuote(false, original, [quote], quote),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(true, original, [second], quote),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        original,
        [{ ...second, version: quote.version }],
        quote,
      ),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        original,
        [quote],
        { ...quote, sourceId: id(8) },
      ),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        original,
        [quote],
        { ...quote, projectId: id(8) },
      ),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        original,
        [{ ...quote, version: 2 }],
        quote,
      ),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        original,
        [{ ...quote, sourceId: id(8) }],
        quote,
      ),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        original,
        [{ ...quote, projectId: id(8) }],
        quote,
      ),
    ).toBeUndefined();
    expect(
      currentArticlePersonQuote(
        true,
        { ...original, id: id(8) },
        [quote],
        quote,
      ),
    ).toBeUndefined();
    expect(canEditLibraryQuote(false, quote, original)).toBe(false);
    expect(canEditLibraryQuote(true, quote, undefined)).toBe(false);
    expect(canEditLibraryQuote(true, quote, { ...original, id: id(5) })).toBe(
      false,
    );
    expect(
      canEditLibraryQuote(true, quote, { ...original, projectId: id(6) }),
    ).toBe(false);
  });

  it("PATCHes the expected version and uses the returned version for Undo", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(saved))
      .mockResolvedValueOnce(
        Response.json({ ...saved, hidden: false, version: 3 }),
      );
    const signal = new AbortController().signal;
    const receipt = await setSourceHidden(request, original, true, signal);
    await setSourceHidden(request, receipt, false, signal);
    expect(request).toHaveBeenNthCalledWith(
      1,
      `/api/projects/${original.projectId}/sources/${original.id}`,
      expect.objectContaining({
        method: "PATCH",
        signal,
        body: JSON.stringify({ expectedVersion: 1, hidden: true }),
      }),
      undefined,
    );
    expect(request).toHaveBeenNthCalledWith(
      2,
      expect.any(String),
      expect.objectContaining({
        body: JSON.stringify({ expectedVersion: 2, hidden: false }),
      }),
      undefined,
    );
  });

  it.each([
    { ...saved, id: id(3) },
    { ...saved, projectId: id(3) },
    { ...saved, hidden: false },
    { ...saved, hidden: undefined },
  ])("rejects a mismatched PATCH receipt %#", async (receipt) => {
    const request = vi.fn().mockResolvedValue(Response.json(receipt));
    await expect(
      setSourceHidden(request, original, true, new AbortController().signal),
    ).rejects.toThrow();
  });
});

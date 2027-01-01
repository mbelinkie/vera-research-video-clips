import { describe, expect, it, vi } from "vitest";
import {
  ImportWebPageRequestSchema,
  LibrarySourceSchema,
  SourceKeywordHitsQuerySchema,
  LibraryItemSchema,
} from "@research-video/contracts";
import {
  createResearchSource,
  deleteLibraryItem,
  jsonWrite,
  catalogPageReader,
  keywordPageReader,
  catalogPageWithRecoveryReader,
  lastMatchingLibraryPage,
  researchPageSize,
  listAllItems,
  readSourceSnapshot,
  readItemSnapshot,
  readImportOrigin,
  catalogDetailReader,
  keptItemReason,
  ResearchRequestError,
  ResearchScopeError,
  listSources,
  readItemCount,
  readSourceCounts,
  readSavedSourcePicture,
  verifySource,
} from "./research-library-data.ts";

const projectId = "019fbd01-1c70-72ea-8dbc-000000000001";
const source = LibrarySourceSchema.parse({
  id: "019fbd01-1c70-72ea-8dbc-000000000003",
  projectId,
  version: 1,
  kind: "offline",
  details: {},
  bibliography: {},
});
const signal = new AbortController().signal;

describe("Sources list reads", () => {
  it("merges exact keyword page deltas, changes hit-only bodies and rejects unknown or refused revisions", async () => {
    const query = SourceKeywordHitsQuerySchema.parse({});
    const keywordId = "019fbd01-1c70-72ea-8dbc-000000000099";
    const row = {
      source: { ...source, kind: "web_page", hidden: false, loggedCounts: [] },
      hits: { state: "pending", total: null, counts: [], identity: null },
    };
    const ready = {
      ...row,
      hits: {
        state: "complete",
        total: 1,
        counts: [{ keywordId, occurrenceCount: 1 }],
        identity: {
          kind: "web_page",
          contentKey: "e".repeat(64),
          matcherVersion: 1,
        },
      },
    };
    const revision = "a".repeat(64),
      newRevision = "b".repeat(64);
    const entry = { id: source.id, revision };
    const page = {
      projectId,
      query,
      keywordSetVersion: 1,
      revision,
      visibleSourceCount: 1,
      visiblePendingSourceCount: 1,
      visibleErrorSourceCount: 0,
      matchedSourceCount: 1,
      totals: [
        { keywordId, label: "Fixture", occurrenceCount: 0, sourceCount: 0 },
      ],
    };
    const response = (rows: unknown[], complete = false) =>
      Response.json({
        ...page,
        ...(complete
          ? {
              visiblePendingSourceCount: 0,
              totals: [
                {
                  keywordId,
                  label: "Fixture",
                  occurrenceCount: 1,
                  sourceCount: 1,
                },
              ],
            }
          : {}),
        rows,
      });
    const request = vi
      .fn()
      .mockResolvedValueOnce(response([{ ...entry, row }]))
      .mockResolvedValueOnce(response([entry]))
      .mockResolvedValueOnce(
        response([{ ...entry, revision: newRevision, row: ready }], true),
      )
      .mockResolvedValueOnce(Response.json(null, { status: 403 }))
      .mockResolvedValueOnce(
        response([{ ...entry, revision: newRevision }], true),
      );
    const read = keywordPageReader(request, projectId, query);
    expect((await read(signal)).rows[0]?.hits.state).toBe("pending");
    expect((await read(signal)).rows[0]?.hits.state).toBe("pending");
    expect(JSON.parse(request.mock.calls[1]![1].body).known).toEqual([
      revision,
    ]);
    expect((await read(signal)).rows[0]?.hits).toMatchObject({
      state: "complete",
      total: 1,
    });
    expect(JSON.parse(request.mock.calls[2]![1].body).known).toEqual([
      revision,
    ]);
    await expect(read(signal)).rejects.toMatchObject({ status: 403 });
    await expect(read(signal)).rejects.toBeInstanceOf(ResearchScopeError);
    expect(JSON.parse(request.mock.calls[4]![1].body).known).toEqual([]);
  });

  it("opts in on the page only, passes cancellation and preserves count order", async () => {
    const loggedCounts = [
      { kind: "still", count: 101 },
      { kind: "clip", count: 1 },
    ];
    const revision = "a".repeat(32);
    const row = { ...source, loggedCounts };
    const identity = { id: row.id, projectId, revision };
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ ...identity, row }]))
      .mockResolvedValueOnce(Response.json([identity]))
      .mockResolvedValueOnce(Response.json(null, { status: 403 }))
      .mockResolvedValueOnce(Response.json([identity]));
    const filter = "offset=30&hidden=only&topic=Evidence";
    const read = catalogPageReader(request, projectId, filter, true);
    expect(await read(signal)).toEqual([row]);
    expect(await read(signal)).toEqual([row]);
    const endpoint = `/api/projects/${projectId}/sources?${filter}&includeLoggedCounts=true&known=`;
    expect(request).toHaveBeenNthCalledWith(1, endpoint, { signal }, undefined);
    expect(request).toHaveBeenNthCalledWith(
      2,
      endpoint + revision,
      { signal },
      undefined,
    );
    await expect(read(signal)).rejects.toMatchObject({ status: 403 });
    await expect(read(signal)).rejects.toBeInstanceOf(ResearchScopeError);
    expect(request).toHaveBeenNthCalledWith(4, endpoint, { signal }, undefined);
  });

  it("rejects omitted counts on opt-in but accepts empty counts and ordinary old responses", async () => {
    const missing = async () => Response.json([source]);
    await expect(
      catalogPageReader(missing, projectId, "", true)(signal),
    ).rejects.toThrow("Logged counts were missing");
    expect(
      await listSources(missing, projectId, new URLSearchParams(), signal),
    ).toEqual([source]);
    const read = catalogPageReader(
      async () => Response.json([{ ...source, loggedCounts: [] }]),
      projectId,
      "",
      true,
    );
    expect(await read(signal)).toEqual([{ ...source, loggedCounts: [] }]);
  });

  it("reads exact totals without paging and rejects malformed totals", async () => {
    const request = vi.fn(async () =>
      Response.json({ visible: 104, hidden: 103 }),
    );
    expect(await readSourceCounts(request, projectId, signal)).toEqual({
      visible: 104,
      hidden: 103,
    });
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/source-counts`,
      { signal },
      undefined,
    );
    await expect(
      readSourceCounts(
        async () => Response.json({ visible: 104 }),
        projectId,
        signal,
      ),
    ).rejects.toThrow();
  });

  it("reads the exact project item total from the server", async () => {
    const request = vi.fn(async () => Response.json({ total: 203 }));
    expect(await readItemCount(request, projectId, signal)).toEqual({
      total: 203,
    });
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/item-count?includePages=true`,
      { signal },
      undefined,
    );
    await expect(
      readItemCount(async () => Response.json({}), projectId, signal),
    ).rejects.toThrow();
  });
});

describe("source create disposition", () => {
  const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
  const source = {
    id: "019fbb95-cd76-7920-93fa-e23ba755ee3f",
    projectId,
    kind: "web_page",
    bibliography: {
      url: { value: "https://example.com/shared", state: "confirmed" },
    },
    details: {
      submittedUrl: "https://example.com/shared",
      extraction: { status: "failed", reason: "unavailable" },
    },
    version: 1,
  };

  it.each([200, 201])(
    "preserves the bare record and distinguishes %i",
    async (status) => {
      const request = vi.fn(async () => Response.json(source, { status }));
      const body = jsonWrite("POST", {
        mode: "public_url",
        url: "https://example.com/shared?utm_source=mine",
        idempotencyKey: "deliberate-intent",
      });
      const result = await createResearchSource(
        request,
        "/sources",
        body,
        "local",
      );
      expect(result.reused).toBe(status === 200);
      expect(verifySource(result.source, projectId)).toEqual(source);
      expect(request).toHaveBeenCalledWith("/sources", body, "local");
      expect(JSON.parse(body.body as string).url).toContain("utm_source=mine");
    },
  );

  it("retains the named refusal instead of treating it as reuse", async () => {
    const request = async () =>
      Response.json(
        {
          error: {
            code: "conflict",
            retryable: false,
            message: "Changed by Bob; reload to see it.",
          },
        },
        { status: 409 },
      );
    await expect(
      createResearchSource(request, "/sources", jsonWrite("POST", {})),
    ).rejects.toMatchObject({
      status: 409,
      message: "Changed by Bob; reload to see it.",
    });
  });

  it("accepts a stable public-import key without requiring it of old callers", () => {
    const input = { mode: "public_url", url: "https://example.com/shared" };
    expect(ImportWebPageRequestSchema.parse(input)).toEqual(input);
    expect(
      ImportWebPageRequestSchema.parse({ ...input, idempotencyKey: "intent" }),
    ).toEqual({ ...input, idempotencyKey: "intent" });
  });
});

describe("scoped paginated reads", () => {
  const makeItem = (index: number, version = 1) => ({
    id: `019fbd01-1c70-72ea-8dbc-${String(index + 100).padStart(12, "0")}`,
    projectId,
    sourceId: source.id,
    kind: "quote",
    createdBy: "019fbd01-1c70-72ea-8dbc-000000000002",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    version,
    notes: "",
    topics: [],
    content: { text: "test" },
  });
  const first = Array.from({ length: 100 }, (_, i) => makeItem(i));

  it("preserves the server order of known body-free rows when source titles change", async () => {
    const rows = [makeItem(1), makeItem(2), makeItem(3)];
    const entries = rows.map((row, i) => ({
      id: row.id,
      projectId,
      revision: String(i + 1).repeat(32),
      row,
    }));
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(entries))
      .mockResolvedValueOnce(
        Response.json(
          [entries[2]!, entries[0]!, entries[1]!].map(
            ({ row: _row, ...entry }) => entry,
          ),
        ),
      );
    const read = catalogPageReader(
      request,
      projectId,
      "sort=src&limit=3&hidden=exclude",
      false,
    );
    expect(await read(signal)).toEqual(rows);
    expect(await read(signal)).toEqual([rows[2], rows[0], rows[1]]);
    expect(request).toHaveBeenNthCalledWith(
      2,
      `/api/projects/${projectId}/items?sort=src&limit=3&hidden=exclude&includePages=true&known=${entries.map((e) => e.revision).join(".")}`,
      { signal },
      undefined,
    );
  });

  const matchingIdentities = (count: number) =>
    Array.from({ length: count }, (_, index) => {
      const { id, projectId, sourceId, version, createdAt, createdBy } =
        makeItem(index);
      return {
        id,
        projectId,
        sourceId,
        version,
        createdAt,
        createdBy,
        hidden: true,
      };
    });

  const recoveryScope = {};

  it.each([
    [1, 0, 0],
    [1, researchPageSize, 0],
    [2, researchPageSize * 2, 1],
    [2, researchPageSize + 1, 1],
    [3, 1, 0],
    [1, researchPageSize + 1, undefined],
    [0, 0, undefined],
  ] as const)(
    "only retreats from page %i with %i matches",
    (page, count, expected) => {
      expect(lastMatchingLibraryPage(page, count)).toBe(expected);
    },
  );

  it.each([
    [1, 0, 0],
    [1, researchPageSize, 0],
    [3, researchPageSize - 1, 0],
    [2, researchPageSize + 1, 1],
    [1, researchPageSize + 1, undefined],
  ] as const)(
    "reads exact matching identities for empty page %i with %i matches",
    async (page, count, expected) => {
      const filter = new URLSearchParams({
        limit: String(researchPageSize),
        offset: String(page * researchPageSize),
        sort: "old",
        hidden: "only",
        kind: "quote",
        topic: "Evidence & notes",
        q: "some needle",
        logger: source.id,
        sourceId: source.id,
        exportStatus: "exported",
        updatedSince: "2026-12-01T00:00:00.000Z",
      });
      const request = vi
        .fn()
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json(matchingIdentities(count)));
      const read = catalogPageWithRecoveryReader(
        request,
        projectId,
        filter.toString(),
        false,
        () => recoveryScope,
        page,
      );
      expect(await read(signal)).toEqual(
        expected === undefined
          ? { rows: [] }
          : { rows: [], recoveryPage: expected, recoveryScope },
      );
      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenNthCalledWith(
        1,
        `/api/projects/${projectId}/items?${filter}&includePages=true&known=`,
        { signal },
        undefined,
      );
      expect(request).toHaveBeenNthCalledWith(
        2,
        `/api/projects/${projectId}/items/snapshot?sort=old&hidden=only&kind=quote&topic=Evidence+%26+notes&q=some+needle&logger=${source.id}&sourceId=${source.id}&exportStatus=exported&updatedSince=2026-12-01T00%3A00%3A00.000Z&includePages=true`,
        { signal },
        undefined,
      );
    },
  );

  it.each([
    [false, true, 0],
    [false, false, 1],
    [true, true, 1],
  ] as const)(
    "does not probe excluded empty pages (sources=%s, recovery=%s, page=%i)",
    async (sources, recover, page) => {
      const request = vi.fn(async () => Response.json([]));
      const read = catalogPageWithRecoveryReader(
        request,
        projectId,
        `limit=${researchPageSize}&offset=${page * researchPageSize}`,
        sources,
        () => (recover ? recoveryScope : undefined),
        page,
      );
      expect(await read(signal)).toEqual({ rows: [] });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("keeps healthy nonfirst pages and their known-revision cache", async () => {
    const row = makeItem(researchPageSize);
    const identity = { id: row.id, projectId, revision: "a".repeat(32) };
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([{ ...identity, row }]))
      .mockResolvedValueOnce(Response.json([identity]));
    const filter = `limit=${researchPageSize}&offset=${researchPageSize}&hidden=exclude`;
    const read = catalogPageWithRecoveryReader(
      request,
      projectId,
      filter,
      false,
      () => recoveryScope,
      1,
    );
    expect(await read(signal)).toEqual({ rows: [row] });
    expect(await read(signal)).toEqual({ rows: [row] });
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(
      2,
      `/api/projects/${projectId}/items?${filter}&includePages=true&known=${identity.revision}`,
      { signal },
      undefined,
    );
  });

  it("re-probes a contradictory empty page on the next read", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json(matchingIdentities(researchPageSize + 1)),
      )
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(
        Response.json(matchingIdentities(researchPageSize)),
      );
    const read = catalogPageWithRecoveryReader(
      request,
      projectId,
      `offset=${researchPageSize}`,
      false,
      () => recoveryScope,
      1,
    );
    expect(await read(signal)).toEqual({ rows: [] });
    expect(await read(signal)).toEqual({
      rows: [],
      recoveryPage: 0,
      recoveryScope,
    });
    expect(request).toHaveBeenCalledTimes(4);
  });

  it.each([401, 403, 404, 503])(
    "propagates page and snapshot HTTP %i instead of returning a hint",
    async (status) => {
      for (const failSnapshot of [false, true]) {
        const request = vi.fn();
        if (failSnapshot) request.mockResolvedValueOnce(Response.json([]));
        request.mockResolvedValueOnce(Response.json({}, { status }));
        const read = catalogPageWithRecoveryReader(
          request,
          projectId,
          `offset=${researchPageSize}`,
          false,
          () => recoveryScope,
          1,
        );
        await expect(read(signal)).rejects.toMatchObject({ status });
        expect(request).toHaveBeenCalledTimes(failSnapshot ? 2 : 1);
      }
    },
  );

  it("rejects invalid or foreign matching identities instead of retreating", async () => {
    const identity = matchingIdentities(1)[0]!;
    for (const rows of [
      [{ ...identity, projectId: source.id }],
      [{ ...identity, sourceId: projectId }],
      [identity, identity],
    ]) {
      const request = vi
        .fn()
        .mockResolvedValueOnce(Response.json([]))
        .mockResolvedValueOnce(Response.json(rows));
      const read = catalogPageWithRecoveryReader(
        request,
        projectId,
        `offset=${researchPageSize}&sourceId=${source.id}`,
        false,
        () => recoveryScope,
        1,
      );
      await expect(read(signal)).rejects.toBeInstanceOf(ResearchScopeError);
    }
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json([{}]));
    await expect(
      catalogPageWithRecoveryReader(
        request,
        projectId,
        `offset=${researchPageSize}`,
        false,
        () => recoveryScope,
        1,
      )(signal),
    ).rejects.toThrow();
  });

  it.each([1, 2])(
    "aborts when request %i ignores cancellation",
    async (abortAt) => {
      const controller = new AbortController();
      const request = vi.fn(async () => {
        if (request.mock.calls.length === abortAt) controller.abort();
        return Response.json(
          request.mock.calls.length === 1 ? [] : matchingIdentities(1),
        );
      });
      const read = catalogPageWithRecoveryReader(
        request,
        projectId,
        `offset=${researchPageSize}`,
        false,
        () => recoveryScope,
        1,
      );
      await expect(read(controller.signal)).rejects.toMatchObject({
        name: "AbortError",
      });
      expect(request).toHaveBeenCalledTimes(abortAt);
    },
  );

  it.each([1, 2])(
    "drops a recovery hint after eligibility changes during request %i",
    async (changeAt) => {
      let scope: object | undefined = recoveryScope;
      const request = vi.fn(async () => {
        if (request.mock.calls.length === changeAt) scope = {};
        return Response.json(
          request.mock.calls.length === 1 ? [] : matchingIdentities(1),
        );
      });
      const read = catalogPageWithRecoveryReader(
        request,
        projectId,
        `offset=${researchPageSize}`,
        false,
        () => scope,
        1,
      );
      expect(await read(signal)).toEqual({ rows: [] });
      expect(request).toHaveBeenCalledTimes(changeAt);
    },
  );

  it("pins detail only to the exact project and record requested", async () => {
    const item = makeItem(1);
    const request = vi.fn(async () => Response.json(item));
    expect(
      await catalogDetailReader(request, projectId, item.id)(signal),
    ).toEqual(item);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/items/${item.id}?includePages=true&known=`,
      { signal },
      undefined,
    );
    await expect(
      catalogDetailReader(request, projectId, makeItem(2).id)(signal),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    await expect(
      catalogDetailReader(
        request,
        "019fbd01-1c70-72ea-8dbc-000000000009",
        item.id,
      )(signal),
    ).rejects.toBeInstanceOf(ResearchScopeError);
  });

  it("does not dispatch a GET for an already canceled scope", async () => {
    const controller = new AbortController();
    controller.abort();
    const request = vi.fn(async () => Response.json(first));
    await expect(
      listAllItems(request, projectId, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();
  });

  it("does not accept or paginate a response after cancellation even if the transport ignores the signal", async () => {
    const controller = new AbortController();
    const request = vi.fn(async () => {
      controller.abort();
      return Response.json(first);
    });
    await expect(
      listAllItems(request, projectId, controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("deduplicates shifted offset pages by stable ID and retains the highest observed version", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json([makeItem(99, 2), makeItem(100)]));
    const rows = await listAllItems(request, projectId, signal, {
      sourceId: source.id,
    });
    expect(rows).toHaveLength(101);
    expect(rows[99]).toMatchObject({ id: first[99]!.id, version: 2 });
    expect(rows[100]).toMatchObject({ id: makeItem(100).id });
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("rejects the entire read on a foreign-source second page or authoritative denial", async () => {
    const wrong = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(
        Response.json([{ ...makeItem(100), sourceId: makeItem(101).id }]),
      );
    await expect(
      listAllItems(wrong, projectId, signal, { sourceId: source.id }),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    const denied = vi
      .fn()
      .mockResolvedValueOnce(Response.json(first))
      .mockResolvedValueOnce(Response.json({}, { status: 403 }));
    await expect(listAllItems(denied, projectId, signal)).rejects.toMatchObject(
      { status: 403 },
    );
  });
});

describe("body-free catalog identity reads", () => {
  const sourceIdentity = {
    id: source.id,
    projectId,
    version: 1,
    hidden: false,
    addedAt: null,
    addedBy: null,
  };
  const itemIdentity = {
    id: "019fbd01-1c70-72ea-8dbc-000000000004",
    projectId,
    sourceId: source.id,
    version: 1,
    hidden: false,
    createdAt: "2026-01-01T00:00:00.000Z",
    createdBy: source.id,
  };
  it("reads only metadata, re-reads same-version hides and removes absent records", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([sourceIdentity]))
      .mockResolvedValueOnce(
        Response.json([{ ...sourceIdentity, hidden: true }]),
      )
      .mockResolvedValueOnce(Response.json([]));
    expect(await readSourceSnapshot(request, projectId, signal)).toEqual([
      sourceIdentity,
    ]);
    expect(await readSourceSnapshot(request, projectId, signal)).toEqual([
      { ...sourceIdentity, hidden: true },
    ]);
    expect(await readSourceSnapshot(request, projectId, signal)).toEqual([]);
    expect(request.mock.calls.map((call) => call[0])).toEqual(
      Array(3).fill(`/api/projects/${projectId}/sources/snapshot`),
    );
  });
  it("rejects wrong project, duplicate identity, unexpected full bodies, and wrong source", async () => {
    for (const rows of [
      [{ ...sourceIdentity, projectId: source.id }],
      [sourceIdentity, sourceIdentity],
    ]) {
      await expect(
        readSourceSnapshot(async () => Response.json(rows), projectId, signal),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    }
    await expect(
      readSourceSnapshot(
        async () => Response.json([{ ...sourceIdentity, bibliography: {} }]),
        projectId,
        signal,
      ),
    ).rejects.toThrow();
    await expect(
      readItemSnapshot(
        async () => Response.json([itemIdentity]),
        projectId,
        signal,
        new URLSearchParams({ sourceId: itemIdentity.id }),
      ),
    ).rejects.toBeInstanceOf(ResearchScopeError);
  });
  it("passes exact filtered snapshot query and aborts even when transport ignores cancellation", async () => {
    const request = vi.fn(async () => Response.json([itemIdentity]));
    const filter = new URLSearchParams({ hidden: "exclude", q: "needle" });
    expect(await readItemSnapshot(request, projectId, signal, filter)).toEqual([
      itemIdentity,
    ]);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/items/snapshot?hidden=exclude&q=needle&includePages=true`,
      { signal },
      undefined,
    );
    const controller = new AbortController();
    await expect(
      readItemSnapshot(
        async () => {
          controller.abort();
          return Response.json([itemIdentity]);
        },
        projectId,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("Library quote deletion", () => {
  const quote = LibraryItemSchema.parse({
    id: "019fbd01-1c70-72ea-8dbc-000000000004",
    projectId,
    sourceId: source.id,
    kind: "quote",
    createdBy: "019fbd01-1c70-72ea-8dbc-000000000005",
    version: 7,
    notes: "",
    topics: [],
    content: { text: "Exact quotation" },
    createdAt: "2026-11-19T12:00:00.000Z",
    updatedAt: "2026-11-19T12:00:00.000Z",
  });

  it("deletes the scoped quote at the displayed version and accepts only a 204 receipt", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(new Response(null, { status: 204 }));
    await deleteLibraryItem(request, quote, signal);
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/items/${quote.id}`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: '{"expectedVersion":7}',
        signal,
      },
      undefined,
    );
    request.mockResolvedValue(new Response(null, { status: 200 }));
    await expect(deleteLibraryItem(request, quote, signal)).rejects.toThrow(
      "Unexpected item deletion status",
    );
    request.mockResolvedValue(
      Response.json(
        {
          error: {
            code: "conflict",
            message: "Reload the updated quote before deleting it.",
            retryable: false,
          },
        },
        { status: 409 },
      ),
    );
    await expect(
      deleteLibraryItem(request, quote, signal),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("sends the same delete for a clip, still or audio item, and nothing once aborted (#1058)", async () => {
    const request = vi
      .fn()
      .mockImplementation(async () => new Response(null, { status: 204 }));
    for (const [kind, content] of [
      ["clip", { startMs: 0, endMs: 1000 }],
      ["still", {}],
      ["audio", { startMs: 0, endMs: 1000 }],
    ] as const) {
      const item = LibraryItemSchema.parse({ ...quote, kind, content });
      await deleteLibraryItem(request, item, signal);
    }
    expect(request).toHaveBeenCalledTimes(3);
    await expect(
      deleteLibraryItem(request, quote, AbortSignal.abort()),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("says why an item was kept only when hiding it would still work (#1058)", () => {
    const why = (code: string, status = 409) =>
      keptItemReason(new ResearchRequestError(status, "Server", code), "clip");
    expect(why("library_item_in_use")).toContain("A script uses this clip");
    expect(why("library_item_exported")).toContain("has been exported");
    expect(why("library_item_use_unknown", 503)).toContain("couldn’t check");
    expect(why("conflict")).toBeUndefined();
    expect(keptItemReason(new Error("Offline"), "clip")).toBeUndefined();
  });
});

it("marks one Library visit using the authenticated project path and validates the receipt", async () => {
  const { markLibrarySeen } = await import("./research-library-data.ts");
  const receipt = { previousSeenAt: null, seenAt: "2026-12-18T10:00:00.000Z" };
  const request = vi
    .fn()
    .mockResolvedValueOnce(Response.json(receipt))
    .mockResolvedValueOnce(Response.json({ ...receipt, seenAt: "invalid" }));
  expect(await markLibrarySeen(request, projectId)).toEqual(receipt);
  expect(request).toHaveBeenCalledWith(
    `/api/projects/${projectId}/library/seen`,
    { method: "POST" },
    undefined,
  );
  await expect(markLibrarySeen(request, projectId)).rejects.toThrow();
});

describe("saved source picture receipt lookup (#696)", () => {
  const itemId = "019fbd01-1c70-72ea-8dbc-000000000004";
  const otherId = "019fbd01-1c70-72ea-8dbc-000000000005";
  const top = {
    captureId: "019fbd01-1c70-72ea-8dbc-000000000006",
    sourceId: source.id,
    assets: [
      {
        role: "top",
        revisionId: "019fbd01-1c70-72ea-8dbc-000000000007",
        width: 100,
        height: 200,
        normalizedRectangles: [],
      },
    ],
  };
  const passage = {
    captureId: "019fbd01-1c70-72ea-8dbc-000000000008",
    sourceId: source.id,
    itemId,
    assets: [{ ...top.assets[0]!, role: "passage" }],
  };
  const topPath = `/api/projects/${projectId}/sources/${source.id}/extension-captures?role=top`;
  const passagePath = `/api/projects/${projectId}/items/${itemId}/extension-capture`;
  const read = (
    request: Parameters<typeof readSavedSourcePicture>[0],
    selected?: string,
    cancellation = signal,
  ) =>
    readSavedSourcePicture(
      request,
      projectId,
      source.id,
      selected,
      cancellation,
    );

  it("reads one exact top receipt or returns absent without paging or fetching pixels", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json([top]))
      .mockResolvedValueOnce(Response.json([]));
    expect(await read(request)).toEqual(top);
    expect(await read(request)).toBeUndefined();
    expect(request.mock.calls).toEqual([
      [topPath, { signal }, undefined],
      [topPath, { signal }, undefined],
    ]);
  });

  it("prefers the exact selected passage without reading top history", async () => {
    const request = vi.fn().mockResolvedValue(Response.json(passage));
    expect(await read(request, itemId)).toEqual(passage);
    expect(request.mock.calls).toEqual([[passagePath, { signal }, undefined]]);
  });

  it.each(["missing", "no-passage"] as const)(
    "falls back once to the top receipt when passage is %s",
    async (missing) => {
      const request = vi
        .fn()
        .mockResolvedValueOnce(
          missing === "missing"
            ? Response.json({}, { status: 404 })
            : Response.json({ ...passage, assets: [] }),
        )
        .mockResolvedValueOnce(Response.json([top]));
      expect(await read(request, itemId)).toEqual(top);
      expect(request.mock.calls).toEqual([
        [passagePath, { signal }, undefined],
        [topPath, { signal }, undefined],
      ]);
    },
  );

  it.each([403, 503])(
    "does not hide passage request error %s with a top fallback",
    async (status) => {
      const request = vi.fn().mockResolvedValue(Response.json({}, { status }));
      await expect(read(request, itemId)).rejects.toMatchObject({ status });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("does not hide a failed top lookup as an absent picture", async () => {
    const request = vi
      .fn()
      .mockResolvedValue(Response.json({}, { status: 503 }));
    await expect(read(request)).rejects.toMatchObject({ status: 503 });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { ...passage, sourceId: otherId },
    { ...passage, itemId: otherId },
  ])(
    "refuses a mismatched passage receipt rather than falling back",
    async (wrong) => {
      const request = vi.fn().mockResolvedValue(Response.json(wrong));
      await expect(read(request, itemId)).rejects.toBeInstanceOf(
        ResearchScopeError,
      );
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { label: "wrong source", receipts: [{ ...top, sourceId: otherId }] },
    { label: "missing top", receipts: [{ ...top, assets: passage.assets }] },
    { label: "multiple receipts", receipts: [top, top] },
  ])(
    "refuses an invalid or mismatched top result: $label",
    async ({ label, receipts }) => {
      const request = vi.fn().mockResolvedValue(Response.json(receipts));
      if (label === "multiple receipts")
        await expect(read(request)).rejects.toThrow();
      else
        await expect(read(request)).rejects.toBeInstanceOf(ResearchScopeError);
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([undefined, itemId])(
    "discards a late receipt after switching source, even on a transport ignoring abort (%s)",
    async (selected) => {
      const controller = new AbortController();
      let release!: (response: Response) => void;
      const request = vi.fn(
        () =>
          new Promise<Response>((resolve) => {
            release = resolve;
          }),
      );
      const old = read(request, selected, controller.signal);
      controller.abort();
      release(Response.json(selected ? passage : [top]));
      await expect(old).rejects.toMatchObject({ name: "AbortError" });
      expect(request).toHaveBeenCalledTimes(1);
    },
  );
});

it("passes keyword ID and pagination to the server and uses only the returned source rows", async () => {
  const request = vi.fn(async () => Response.json([]));
  const keywordId = "019fbd01-1c70-72ea-8dbc-000000000099";
  const read = catalogPageReader(
    request,
    projectId,
    `keywordId=${keywordId}&offset=30&hidden=exclude`,
    true,
  );
  expect(await read(signal)).toEqual([]);
  expect(request).toHaveBeenCalledWith(
    `/api/projects/${projectId}/sources?keywordId=${keywordId}&offset=30&hidden=exclude&includeLoggedCounts=true&known=`,
    { signal },
    undefined,
  );
});

describe("target-scoped import origin resolution (#293)", () => {
  const item = LibraryItemSchema.parse({
    id: "019fbd01-1c70-72ea-8dbc-000000000004",
    projectId,
    sourceId: source.id,
    kind: "quote",
    createdBy: "019fbd01-1c70-72ea-8dbc-000000000005",
    version: 7,
    notes: "",
    topics: [],
    content: { text: "Copied quotation" },
    createdAt: "2026-11-19T12:00:00.000Z",
    updatedAt: "2026-11-19T12:00:00.000Z",
    importProvenance: {
      originProjectId: "019fbd01-1c70-72ea-8dbc-000000000006",
      originProjectName: "Old name",
      originItemId: "019fbd01-1c70-72ea-8dbc-000000000007",
      originVersion: 3,
      importedBy: "019fbd01-1c70-72ea-8dbc-000000000005",
      importedAt: "2026-11-19T12:00:00.000Z",
      operationId: "019fbd01-1c70-72ea-8dbc-000000000008",
    },
  });
  const identity = {
    projectId,
    itemId: item.id,
    originProjectId: item.importProvenance!.originProjectId,
    originItemId: item.importProvenance!.originItemId,
    originVersion: item.importProvenance!.originVersion,
  };
  const member = {
    ...identity,
    access: "member",
    currentProjectName: "Renamed",
  };
  it("reads only the target copy route and accepts exact member or unavailable receipts", async () => {
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(member))
      .mockResolvedValueOnce(
        Response.json({ ...identity, access: "unavailable" }),
      );
    expect(await readImportOrigin(request, projectId, item, signal)).toEqual(
      member,
    );
    expect(await readImportOrigin(request, projectId, item, signal)).toEqual({
      ...identity,
      access: "unavailable",
    });
    expect(request).toHaveBeenCalledWith(
      `/api/projects/${projectId}/items/${item.id}/import-origin`,
      { signal },
      undefined,
    );
  });
  it.each([
    { projectId: source.id },
    { itemId: source.id },
    { originProjectId: projectId },
    { originItemId: item.id },
    { originVersion: 4 },
  ])(
    "rejects a receipt bound to another target or origin %j",
    async (patch) => {
      await expect(
        readImportOrigin(
          async () => Response.json({ ...member, ...patch }),
          projectId,
          item,
          signal,
        ),
      ).rejects.toBeInstanceOf(ResearchScopeError);
    },
  );
  it("does not issue reads for ordinary items, a wrong project or a canceled request", async () => {
    const request = vi.fn(async () => Response.json(member));
    const { importProvenance: _history, ...ordinary } = item;
    await expect(
      readImportOrigin(request, projectId, ordinary, signal),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    await expect(
      readImportOrigin(request, source.id, item, signal),
    ).rejects.toBeInstanceOf(ResearchScopeError);
    await expect(
      readImportOrigin(request, projectId, item, AbortSignal.abort()),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(request).not.toHaveBeenCalled();
  });
  it("refuses a successful result after cancellation during JSON parsing", async () => {
    const controller = new AbortController();
    const response = Response.json(member);
    vi.spyOn(response, "json").mockImplementation(async () => {
      controller.abort();
      return member;
    });
    await expect(
      readImportOrigin(
        async () => response,
        projectId,
        item,
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

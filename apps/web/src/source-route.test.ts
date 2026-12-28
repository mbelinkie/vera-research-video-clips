import { describe, expect, it, vi } from "vitest";
import { LibrarySourceSchema } from "@research-video/contracts";
import { SourceKeywordResolveRequestSchema } from "@research-video/contracts/source-keyword-target";
import type { ResearchRequest } from "./research-library-data.ts";
import {
  findYouTubeSource,
  matchingYouTubeSource,
  keywordWordIndex,
  keywordTimedSegment,
} from "./source-route.ts";
import {
  readFirstKeywordTarget,
  revalidateFirstKeywordTarget,
} from "./keyword-target-read.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const otherProject = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const otherId = "019fbb95-cd76-7920-93fa-e23ba755ee44";
const url = "https://www.youtube.com/watch?v=M7lc1UVf-VE";
const short = "https://youtu.be/M7lc1UVf-VE?t=15";
const source = LibrarySourceSchema.parse({
  projectId,
  id: sourceId,
  kind: "youtube",
  version: 1,
  bibliography: {},
  details: {},
  sourceIdentity: {
    schemaVersion: 1,
    provider: "youtube",
    providerMediaId: "M7lc1UVf-VE",
    canonicalUrl: url,
  },
});

describe("canonical YouTube source routing", () => {
  it("uses exact project and provider identity, not a title or the first row", () => {
    const wrongProject = { ...source, projectId: otherProject };
    const wrongVideo = LibrarySourceSchema.parse({
      ...source,
      id: otherId,
      sourceIdentity: {
        schemaVersion: 1,
        provider: "youtube",
        providerMediaId: "abcdefghijk",
        canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
      },
    });
    expect(
      matchingYouTubeSource(
        [wrongProject, wrongVideo, source],
        projectId,
        short,
      ),
    ).toEqual(source);
    expect(
      matchingYouTubeSource([wrongProject, wrongVideo], projectId, short),
    ).toBeUndefined();
  });

  it("supports a legacy provider ID and rejects ambiguous catalog identity", () => {
    const { sourceIdentity: _identity, ...rest } = source;
    const legacy = LibrarySourceSchema.parse({
      ...rest,
      providerMediaId: "M7lc1UVf-VE",
    });
    expect(matchingYouTubeSource([legacy], projectId, url)).toEqual(legacy);
    expect(() =>
      matchingYouTubeSource(
        [source, { ...legacy, id: otherId }],
        projectId,
        url,
      ),
    ).toThrow("More than one source matches");
  });

  it("looks up a canonical hit or miss once without a write", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([source]))
      .mockResolvedValueOnce(Response.json([]));
    const signal = new AbortController().signal;
    await expect(
      findYouTubeSource(request, projectId, short, signal),
    ).resolves.toEqual({
      source,
      canonicalUrl: url,
    });
    await expect(
      findYouTubeSource(request, projectId, short, signal),
    ).resolves.toEqual({
      source: undefined,
      canonicalUrl: url,
    });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/sources/youtube-lookup?videoId=M7lc1UVf-VE`,
      `/api/projects/${projectId}/sources/youtube-lookup?videoId=M7lc1UVf-VE`,
    ]);
    expect(
      request.mock.calls.every(
        ([, init]) => !init?.method && init?.signal === signal,
      ),
    ).toBe(true);
  });

  it("accepts hidden legacy matches and refuses ambiguous or wrong-identity receipts", async () => {
    const { sourceIdentity: _identity, ...rest } = source;
    const legacy = { ...rest, providerMediaId: "M7lc1UVf-VE", hidden: true };
    const signal = new AbortController().signal;
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json([legacy]))
      .mockResolvedValueOnce(
        Response.json([source, { ...legacy, id: otherId }]),
      )
      .mockResolvedValueOnce(
        Response.json([{ ...legacy, providerMediaId: "abcdefghijk" }]),
      );
    await expect(
      findYouTubeSource(request, projectId, short, signal),
    ).resolves.toEqual({ canonicalUrl: url, source: legacy });
    await expect(
      findYouTubeSource(request, projectId, short, signal),
    ).rejects.toThrow("More than one source matches");
    await expect(
      findYouTubeSource(request, projectId, short, signal),
    ).rejects.toThrow("does not match");
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("refuses cross-project responses and a late response after cancellation", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(
        Response.json([{ ...source, projectId: otherProject }]),
      );
    const controller = new AbortController();
    await expect(
      findYouTubeSource(request, projectId, short, controller.signal),
    ).rejects.toThrow("does not belong");
    let release!: (value: Response) => void;
    request.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const pending = findYouTubeSource(
      request,
      projectId,
      short,
      controller.signal,
    );
    controller.abort();
    release(Response.json([source]));
    await expect(pending).rejects.toThrow();
  });
});

it("binds a rebuilt target to the exact source and rejects invalid times", async () => {
  const { matchesRebuiltTarget, rebuiltTargetTime } =
    await import("./source-route.ts");
  const target = {
    intentId: "open:1",
    projectId,
    sourceId,
    providerMediaId: "M7lc1UVf-VE",
    canonicalUrl: url,
    kind: "clip",
    clipId: otherId,
    startMs: 1000,
    endMs: 2000,
  } as const;
  expect(matchesRebuiltTarget(target, source, projectId)).toBe(true);
  expect(
    matchesRebuiltTarget(
      target,
      { ...source, projectId: otherProject },
      projectId,
    ),
  ).toBe(false);
  expect(
    matchesRebuiltTarget({ ...target, sourceId: otherId }, source, projectId),
  ).toBe(false);
  expect(
    matchesRebuiltTarget(
      { ...target, providerMediaId: "abcdefghijk" },
      source,
      projectId,
    ),
  ).toBe(false);
  expect(
    matchesRebuiltTarget({ ...target, canonicalUrl: short }, source, projectId),
  ).toBe(false);
  // Legacy rows have only a provider ID, so the target's own canonical URL
  // must be checked independently of the structured identity comparison.
  const { sourceIdentity: _identity, ...legacyFields } = source;
  const legacy = LibrarySourceSchema.parse({
    ...legacyFields,
    providerMediaId: target.providerMediaId,
  });
  expect(matchesRebuiltTarget(target, legacy, projectId)).toBe(true);
  expect(
    matchesRebuiltTarget({ ...target, canonicalUrl: short }, legacy, projectId),
  ).toBe(false);
  expect(
    matchesRebuiltTarget(
      { ...target, projectId: otherProject },
      source,
      projectId,
    ),
  ).toBe(false);
  expect(
    matchesRebuiltTarget(
      target,
      { ...source, kind: "web" } as unknown as typeof source,
      projectId,
    ),
  ).toBe(false);
  expect(
    matchesRebuiltTarget(
      target,
      {
        ...source,
        sourceIdentity: { ...source.sourceIdentity!, canonicalUrl: short },
      },
      projectId,
    ),
  ).toBe(false);
  expect(
    matchesRebuiltTarget(
      target,
      {
        ...source,
        sourceIdentity: {
          ...source.sourceIdentity!,
          providerMediaId: "abcdefghijk",
        },
      },
      projectId,
    ),
  ).toBe(false);
  expect(
    matchesRebuiltTarget(
      { ...target, canonicalUrl: "not a URL" },
      legacy,
      projectId,
    ),
  ).toBe(false);
  const selection = {
    selectionType: "player_time_range",
    sourceStartMs: 1000,
    sourceEndMs: 2000,
    exportStartMs: 1000,
    exportEndMs: 2000,
    origin: "manual_player",
    speechStatus: "transcript_unavailable",
  } as const;
  expect(rebuiltTargetTime({ ...target, selection }, 2000)).toBe(1000);
  expect(
    rebuiltTargetTime(
      {
        ...target,
        selection: { ...selection, sourceStartMs: 1100, exportStartMs: 1100 },
      },
      2000,
    ),
  ).toBeUndefined();
  expect(
    rebuiltTargetTime(
      {
        ...target,
        selection: { ...selection, sourceEndMs: 1900, exportEndMs: 1900 },
      },
      2000,
    ),
  ).toBeUndefined();
  expect(
    rebuiltTargetTime(
      { ...target, selection: { ...selection, sourceStartMs: -1 } },
      2000,
    ),
  ).toBeUndefined();
  expect(
    rebuiltTargetTime({ ...target, sourceTimeMs: 1 }, 2000.5),
  ).toBeUndefined();
  expect(
    rebuiltTargetTime({ ...target, startMs: -1, sourceTimeMs: 1 }, 2000),
  ).toBeUndefined();
  expect(rebuiltTargetTime({ ...target, endMs: 1999.5 }, 2000)).toBeUndefined();
  expect(rebuiltTargetTime(target, 2000)).toBe(1000);
  expect(rebuiltTargetTime({ ...target, sourceTimeMs: 0 }, 2000)).toBe(0);
  for (const value of [-1, 0.5, NaN, Infinity, 2000])
    expect(
      rebuiltTargetTime({ ...target, sourceTimeMs: value }, 2000),
    ).toBeUndefined();
  expect(rebuiltTargetTime({ ...target, endMs: 2001 }, 2000)).toBeUndefined();
  expect(rebuiltTargetTime({ ...target, endMs: 1000 }, 2000)).toBeUndefined();
});

it("keeps exact lookup receipts separate from rebuilt target authority", async () => {
  const { matchesRebuiltTarget, rebuiltTargetTime } =
    await import("./source-route.ts");
  const target = {
    intentId: "open:integration",
    projectId,
    sourceId,
    providerMediaId: "M7lc1UVf-VE",
    canonicalUrl: url,
    kind: "keyword",
    seekMs: 1000,
    timingPrecision: "word",
    trackId: "track",
    transcriptVersionId: "version",
    aliasPhrase: "exact phrase",
  } as const;
  const request = vi
    .fn<ResearchRequest>()
    .mockResolvedValueOnce(Response.json([source]))
    .mockResolvedValueOnce(Response.json([{ ...source, id: otherId }]))
    .mockResolvedValueOnce(Response.json([source, { ...source, id: otherId }]))
    .mockResolvedValueOnce(
      Response.json([{ ...source, projectId: otherProject }]),
    );
  const signal = new AbortController().signal;
  const hit = await findYouTubeSource(request, projectId, short, signal);
  expect(hit.source).toBeDefined();
  expect(matchesRebuiltTarget(target, hit.source!, projectId)).toBe(true);
  expect(rebuiltTargetTime(target, 1001)).toBe(1000);
  expect(rebuiltTargetTime(target, 1000)).toBeUndefined();
  const replaced = await findYouTubeSource(request, projectId, short, signal);
  expect(replaced.source).toBeDefined();
  expect(matchesRebuiltTarget(target, replaced.source!, projectId)).toBe(false);
  await expect(
    findYouTubeSource(request, projectId, short, signal),
  ).rejects.toThrow("More than one source matches");
  await expect(
    findYouTubeSource(request, projectId, short, signal),
  ).rejects.toThrow("does not belong");
  expect(request.mock.calls.map(([path]) => path)).toEqual(
    Array(4).fill(
      `/api/projects/${projectId}/sources/youtube-lookup?videoId=M7lc1UVf-VE`,
    ),
  );
});

describe("exact Sources keyword target", () => {
  it("maps normalized terms, not substring or raw offsets", () => {
    expect(
      keywordWordIndex(
        ["Ｆｉｎｄ ", "finding, ", "Ｆｉｎｄ ", "café"],
        2,
        "find café",
      ),
    ).toBe(2);
    expect(keywordWordIndex(["finding "], 0, "find")).toBeUndefined();
    expect(keywordWordIndex(["one ", "two"], 1, "two one")).toBeUndefined();
    const cues = [
      { text: "first", startMs: 0, id: "a" },
      { text: "second match", startMs: 0, id: "b" },
    ];
    expect(
      keywordTimedSegment(cues, {
        firstTerm: 2,
        aliasPhrase: "match",
        seekMs: 0,
      })?.id,
    ).toBe("b");
    expect(
      keywordTimedSegment(cues, {
        firstTerm: 2,
        aliasPhrase: "match",
        seekMs: 1,
      }),
    ).toBeUndefined();
  });
  it("rejects foreign, mismatched and cancelled responses and rechecks current identity", async () => {
    const input = SourceKeywordResolveRequestSchema.parse({
      sourceId,
      keywordSetVersion: 1,
      query: {},
      identity: {
        kind: "web_page",
        contentKey: "a".repeat(64),
        matcherVersion: 1,
      },
    });
    const target = {
      kind: "web_keyword",
      projectId,
      sourceId,
      aliasPhrase: "match",
      firstTerm: 2,
      textSha256: "b".repeat(64),
    };
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(
        Response.json({ target: { ...target, projectId: otherProject } }),
      )
      .mockResolvedValueOnce(
        Response.json({ target: { ...target, sourceId: otherId } }),
      )
      .mockResolvedValueOnce(Response.json({ target }))
      .mockResolvedValueOnce(Response.json({ target: null }));
    const signal = new AbortController().signal;
    await expect(
      readFirstKeywordTarget(request, projectId, input, signal),
    ).rejects.toThrow();
    await expect(
      readFirstKeywordTarget(request, projectId, input, signal),
    ).rejects.toThrow();
    const accepted = await readFirstKeywordTarget(
      request,
      projectId,
      input,
      signal,
    );
    expect(accepted).toMatchObject({ ...target, resolution: input });
    if (!accepted || accepted.kind === "clip") throw new Error("Missing hit");
    await expect(
      revalidateFirstKeywordTarget(request, accepted, signal),
    ).resolves.toBe(false);
    const stopped = new AbortController();
    stopped.abort();
    await expect(
      readFirstKeywordTarget(request, projectId, input, stopped.signal),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(4);
  });
});

describe("exact PDF navigation", () => {
  it("binds a typed item to its exact physical page, document and item/source version", async () => {
    const { LibraryItemSchema } = await import("@research-video/contracts");
    const { matchesPdfTarget, readExactPdfTarget } =
      await import("./pdf-source-target.ts");
    const pdf = LibrarySourceSchema.parse({
      projectId,
      id: sourceId,
      kind: "pdf",
      version: 3,
      bibliography: {},
      details: { pageCount: 5 },
    });
    const item = LibraryItemSchema.parse({
      id: otherId,
      projectId,
      sourceId,
      kind: "quote",
      createdBy: otherProject,
      version: 2,
      notes: "",
      topics: [],
      content: { text: "Typed words", pdfTypedPage: { page: 3, label: "i" } },
      createdAt: "2026-11-19T12:00:00.000Z",
      updatedAt: "2026-11-19T12:00:00.000Z",
    });
    const digest = "a".repeat(64);
    const target = {
      kind: "pdf_page" as const,
      intentId: "intent",
      projectId,
      sourceId,
      sourceVersion: 3,
      itemId: otherId,
      itemVersion: 2,
      itemKind: "quote" as const,
      page: 3,
      documentSha256: digest,
    };
    expect(matchesPdfTarget(target, pdf, item, digest)).toBe(true);
    for (const patch of [
      { page: 2 },
      { itemId: sourceId },
      { itemVersion: 3 },
      { sourceVersion: 4 },
      { projectId: otherProject },
      { sourceId: otherId },
      { documentSha256: "b".repeat(64) },
    ])
      expect(matchesPdfTarget({ ...target, ...patch }, pdf, item, digest)).toBe(
        false,
      );
    const request = vi
      .fn<ResearchRequest>()
      .mockImplementation(async () => Response.json(item));
    const signal = new AbortController().signal;
    await expect(
      readExactPdfTarget(request, target, pdf, digest, signal),
    ).resolves.toEqual(item);
    await expect(
      readExactPdfTarget(
        request,
        { ...target, projectId: otherProject },
        pdf,
        digest,
        signal,
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
    const refused = vi
      .fn<ResearchRequest>()
      .mockImplementation(async () => Response.json({}, { status: 403 }));
    await expect(
      readExactPdfTarget(refused, target, pdf, digest, signal),
    ).rejects.toMatchObject({ status: 403 });
    const stale = vi
      .fn<ResearchRequest>()
      .mockImplementation(async () => Response.json({ ...item, version: 3 }));
    await expect(
      readExactPdfTarget(stale, target, pdf, digest, signal),
    ).rejects.toThrow();
  });
});

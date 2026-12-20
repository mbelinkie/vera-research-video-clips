import { describe, expect, it, vi } from "vitest";
import { LibrarySourceSchema } from "@research-video/contracts";
import type { ResearchRequest } from "./research-library-data.ts";
import { findYouTubeSource, matchingYouTubeSource } from "./source-route.ts";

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

  it("reads all pages and hands an unmatched normalized URL to preflight without a write", async () => {
    const first = Array.from({ length: 100 }, (_, index) =>
      LibrarySourceSchema.parse({
        projectId,
        id: `019fbb95-cd76-7920-93fa-${String(index).padStart(12, "0")}`,
        kind: "offline",
        version: 1,
        bibliography: {},
        details: { subtype: "book" },
      }),
    );
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValueOnce(Response.json(first))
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
      `/api/projects/${projectId}/sources?limit=100&offset=0`,
      `/api/projects/${projectId}/sources?limit=100&offset=100`,
      `/api/projects/${projectId}/sources?limit=100&offset=0`,
    ]);
    expect(
      request.mock.calls.every(
        ([, init]) => !init?.method && init?.signal === signal,
      ),
    ).toBe(true);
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
    youtubeVideoId: "M7lc1UVf-VE",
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
      { ...target, youtubeVideoId: "abcdefghijk" },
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
    providerMediaId: target.youtubeVideoId,
  });
  expect(matchesRebuiltTarget(target, legacy, projectId)).toBe(true);
  expect(
    matchesRebuiltTarget({ ...target, canonicalUrl: short }, legacy, projectId),
  ).toBe(false);
  expect(rebuiltTargetTime(target, 2000)).toBe(1000);
  expect(rebuiltTargetTime({ ...target, sourceTimeMs: 0 }, 2000)).toBe(0);
  for (const value of [-1, 0.5, NaN, Infinity, 2000])
    expect(
      rebuiltTargetTime({ ...target, sourceTimeMs: value }, 2000),
    ).toBeUndefined();
  expect(rebuiltTargetTime({ ...target, endMs: 2001 }, 2000)).toBeUndefined();
  expect(rebuiltTargetTime({ ...target, endMs: 1000 }, 2000)).toBeUndefined();
});

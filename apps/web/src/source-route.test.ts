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

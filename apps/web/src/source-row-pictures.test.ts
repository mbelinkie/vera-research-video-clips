import { describe, expect, it, vi } from "vitest";
import {
  LibrarySourceSchema,
  LibraryItemSchema,
  StillAssetManifestSchema,
} from "@research-video/contracts";
import {
  readSourceRowMedia,
  sourceRowMediaTarget,
  sourceRowYouTubePoster,
} from "./source-row-pictures.ts";
import { deferred } from "./test-support/render-record-hook.ts";

const projectId = "00000000-0000-4000-8000-000000000001";
const sourceId = "00000000-0000-4000-8000-000000000002";
const member = "00000000-0000-4000-8000-000000000003";
const itemId = "00000000-0000-4000-8000-000000000004";
const otherId = "00000000-0000-4000-8000-000000000005";
const base = "/api/projects/" + projectId;
const sha256 = "a".repeat(64);
const originalUrl = "https://example.test/image.png";
const source = (kind = "image", details: object = {}) =>
  LibrarySourceSchema.parse({
    id: sourceId,
    projectId,
    version: 1,
    kind,
    bibliography: {},
    details,
    ...(kind === "youtube"
      ? {
          sourceIdentity: {
            schemaVersion: 1,
            provider: "youtube",
            providerMediaId: "private-video",
            canonicalUrl: "https://www.youtube.com/watch?v=private-video",
          },
        }
      : {}),
  });
const still = LibraryItemSchema.parse({
  id: itemId,
  projectId,
  sourceId,
  kind: "still",
  content: {},
  createdBy: member,
  version: 1,
  notes: "",
  topics: [],
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
});
const asset = {
  versionId: "v1",
  sha256,
  byteCount: 100,
  mimeType: "image/png",
  width: 10,
  height: 10,
};
const manifest = (provenance: object = {}) =>
  StillAssetManifestSchema.parse({
    assets: { original: asset, display: asset, thumbnail: asset },
    provenance: { kind: "file", inputSha256: sha256, ...provenance },
  });
const target = sourceRowMediaTarget(projectId, source())!;
const signal = new AbortController().signal;
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });

describe("Source row scoped pictures", () => {
  it("only selects the matching source, not discovery URLs or unrelated kinds", async () => {
    expect(sourceRowMediaTarget(otherId, source())).toBeUndefined();
    expect(sourceRowMediaTarget(projectId, source("web_page"))).toBeUndefined();
    expect(sourceRowMediaTarget(projectId, source("offline"))).toBeUndefined();
    const request = vi.fn();
    // The production reference-picture route only permits offline source
    // owners. A YouTube row must use its honest film fallback without making
    // a request that is guaranteed to be refused.
    expect(sourceRowMediaTarget(projectId, source("youtube"))).toBeUndefined();
    const image = sourceRowMediaTarget(
      projectId,
      source("image", {
        localFile: { sha256, byteSize: 100, format: "png" },
      }),
    )!;
    expect(await readSourceRowMedia(request, image, signal)).toEqual({
      picturePath: base + "/local-files/" + sourceId + "/thumbnail",
    });
    expect(request).not.toHaveBeenCalled();
  });

  it("selects one exact direct kept still, never a crop or another item", async () => {
    const request = vi.fn(async (path: string) => {
      if (path.startsWith(base + "/items?")) {
        expect(
          Object.fromEntries(
            new URL(path, "https://test.invalid").searchParams,
          ),
        ).toEqual({
          kind: "still",
          sourceId,
          hidden: "exclude",
          limit: "9",
          offset: "0",
        });
        return json([{ ...still, id: otherId }, still]);
      }
      if (path === base + "/stills/" + otherId + "/assets")
        return json(
          manifest({
            kind: "still_crop",
            parentItemId: itemId,
            crop: { x: 0, y: 0, width: 0.5, height: 0.5 },
          }),
        );
      expect(path).toBe(base + "/stills/" + itemId + "/assets");
      return json(manifest());
    });
    expect(await readSourceRowMedia(request, target, signal)).toEqual({
      picturePath: base + "/stills/" + itemId + "/assets/thumbnail",
      pictureRevision: "v1",
    });
    expect(request).toHaveBeenCalledTimes(3);
  });

  it.each([
    { ...still, projectId: otherId },
    { ...still, sourceId: otherId },
    { ...still, hidden: true },
    { ...still, kind: "quote", content: { text: "not an image" } },
  ])(
    "refuses mismatched or hidden candidates before manifest reads",
    async (row) => {
      // A unique wrong receipt and a valid manifest must not be masked by
      // duplicate-ID detection or a malformed mock manifest.
      const request = vi.fn(async (path: string) =>
        json(path.includes("/items?") ? [row] : manifest()),
      );
      await expect(
        readSourceRowMedia(request, target, signal),
      ).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses duplicate, overfull, empty, ambiguous and derived candidates", async () => {
    const duplicate = vi.fn(async () => json([still, still]));
    await expect(
      readSourceRowMedia(duplicate, target, signal),
    ).rejects.toThrow();
    const overfull = vi.fn(async () =>
      json(
        Array.from({ length: 9 }, (_, i) => ({
          ...still,
          id: "00000000-0000-4000-8000-00000000001" + i,
        })),
      ),
    );
    expect(await readSourceRowMedia(overfull, target, signal)).toEqual({});
    expect(overfull).toHaveBeenCalledTimes(1);
    const empty = vi.fn(async () => json([]));
    expect(await readSourceRowMedia(empty, target, signal)).toEqual({});
    const ambiguous = vi.fn(async (path: string) =>
      json(
        path.includes("/items?")
          ? [still, { ...still, id: otherId }]
          : manifest(),
      ),
    );
    expect(await readSourceRowMedia(ambiguous, target, signal)).toEqual({});
    for (const p of [
      { kind: "page_picture" },
      { kind: "still_crop" },
      { kind: "file", parentItemId: otherId },
      { kind: "file", crop: { x: 0, y: 0, width: 0.5, height: 0.5 } },
      {
        kind: "file",
        capturePicture: {
          captureId: otherId,
          role: "top",
          revisionId: otherId,
        },
      },
    ]) {
      const request = vi.fn(async (path: string) =>
        json(path.includes("/items?") ? [still] : manifest(p)),
      );
      expect(await readSourceRowMedia(request, target, signal)).toEqual({});
    }
  });

  it("requires matching original URL when saved", async () => {
    const urlTarget = sourceRowMediaTarget(
      projectId,
      source("image", { originalUrl }),
    )!;
    for (const [kind, url, ready] of [
      ["url", originalUrl, true],
      ["url", "https://example.test/other.png", false],
      ["file", originalUrl, true],
      ["file", "https://example.test/other.png", false],
    ] as const) {
      const request = vi.fn(async (path: string) =>
        json(
          path.includes("/items?")
            ? [still]
            : manifest({ kind, sourceUrl: url }),
        ),
      );
      expect(
        Boolean(
          (await readSourceRowMedia(request, urlTarget, signal)).picturePath,
        ),
      ).toBe(ready);
    }
  });

  it("derives a fixed HTTPS poster from a scoped YouTube video ID only", () => {
    const youtube = source("youtube");
    const valid = {
      ...youtube,
      sourceIdentity: {
        ...youtube.sourceIdentity!,
        providerMediaId: "M7lc1UVf-VE",
      },
    };
    expect(sourceRowYouTubePoster(projectId, valid)).toBe(
      "https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg",
    );
    expect(sourceRowYouTubePoster(otherId, valid)).toBeUndefined();
    expect(sourceRowYouTubePoster(projectId, source())).toBeUndefined();
    expect(sourceRowYouTubePoster(projectId, youtube)).toBeUndefined();
    expect(
      sourceRowYouTubePoster(projectId, {
        ...valid,
        sourceIdentity: undefined,
        providerMediaId: "M7lc1UVf-VE",
      }),
    ).toBe("https://i.ytimg.com/vi/M7lc1UVf-VE/hqdefault.jpg");
  });

  it.each([401, 403, 404, 503])(
    "does not return a picture after a failed manifest read (%s)",
    async (status) => {
      const request = vi.fn(async (path: string) =>
        path.includes("/items?") ? json([still]) : json({}, status),
      );
      await expect(
        readSourceRowMedia(request, target, signal),
      ).rejects.toThrow();
    },
  );
  it("rejects an invalid manifest and a late receipt even if transport ignores abort", async () => {
    const invalid = vi.fn(async (path: string) =>
      json(path.includes("/items?") ? [still] : {}),
    );
    await expect(readSourceRowMedia(invalid, target, signal)).rejects.toThrow();
    const pending = deferred<Response>();
    const controller = new AbortController();
    const request = vi.fn(async (path: string) =>
      path.includes("/items?") ? json([still]) : pending.promise,
    );
    const result = readSourceRowMedia(request, target, controller.signal);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(2));
    controller.abort();
    pending.resolve(json(manifest()));
    await expect(result).rejects.toThrow();
  });
});

describe("Source row audio readiness", () => {
  it("reads only saved speech, returning only positive readiness evidence", async () => {
    expect(
      sourceRowMediaTarget(projectId, source("audio", { role: "music" })),
    ).toBeUndefined();
    expect(
      sourceRowMediaTarget(projectId, source("audio", { durationMs: 1234 })),
    ).toBeUndefined();
    const speech = sourceRowMediaTarget(
      projectId,
      source("audio", { role: "speech" }),
    )!;
    const transcript = {
      audioSha256: sha256,
      language: "en",
      model: "synthetic",
      segments: [{ startMs: 0, endMs: 100, text: "Synthetic speech" }],
    };
    const request = vi.fn(async () => json({ transcript }));
    expect(await readSourceRowMedia(request, speech, signal)).toEqual({
      transcriptReady: true,
    });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      base + "/audio/" + sourceId + "/transcript",
      { signal },
      undefined,
    );
    expect(
      await readSourceRowMedia(
        async () => json({ transcript: null }),
        speech,
        signal,
      ),
    ).toEqual({ transcriptReady: false });
    for (const response of [
      json({}, 404),
      json({}, 403),
      json({ transcript: { ...transcript, segments: [] } }),
    ]) {
      await expect(
        readSourceRowMedia(async () => response, speech, signal),
      ).rejects.toThrow();
    }
  });
});

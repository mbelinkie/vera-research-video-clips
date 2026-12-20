import { describe, expect, it, vi } from "vitest";
import {
  LibrarySourceSchema,
  TranscriptWorkspaceResponseSchema,
} from "@research-video/contracts";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import fixture from "../../../tests/fixtures/transcripts/auto-word-timed.json" with { type: "json" };
import {
  createScopedSourceReader,
  offlineVideoTarget,
  readSourceWithOfflineCache,
} from "./offline-video-source.ts";
import {
  ResearchScopeError,
  type ResearchRequest,
} from "./research-library-data.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const sourceId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const version = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const other = "019fbb95-cd76-7920-93fa-e23ba755ee44";
const media = "M7lc1UVf-VE";
const canonicalUrl = `https://www.youtube.com/watch?v=${media}`;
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
    providerMediaId: media,
    canonicalUrl,
  },
});
const target = offlineVideoTarget(projectId, sourceId, source, undefined)!;
const transcript = normalizeTranscriptFixture(fixture);
const cache = TranscriptWorkspaceResponseSchema.parse({
  schemaVersion: 1,
  projectId,
  catalogVideoId: sourceId,
  youtubeVideoId: media,
  transcriptVersionId: version,
  source: "verified-local-cache",
  catalogState: "offline_cached",
  original: transcript,
  english: transcript,
  preferred: { state: "ready", source: "original", transcript },
});
const signal = () => new AbortController().signal;
const failure = (status: number) =>
  Response.json(
    { error: { code: "unavailable", message: "Unavailable", retryable: true } },
    { status },
  );
function requestFor(payload: unknown, status = 503) {
  return vi
    .fn<ResearchRequest>()
    .mockImplementation(async (_path, _init, endpoint) =>
      endpoint === "local" ? Response.json(payload) : failure(status),
    );
}

describe("verified offline video source", () => {
  it("independent explicit identity receipt boundary", async () => {
    const identity = {
      schemaVersion: 1,
      provider: "youtube",
      providerMediaId: media,
      canonicalUrl,
    };
    const good = TranscriptWorkspaceResponseSchema.parse({
      ...cache,
      sourceIdentity: identity,
    });
    await expect(
      readSourceWithOfflineCache(
        requestFor(good),
        projectId,
        sourceId,
        target,
        "en",
        signal(),
      ),
    ).resolves.toMatchObject({ kind: "offline" });
    const wrong = TranscriptWorkspaceResponseSchema.parse({
      ...cache,
      sourceIdentity: { ...identity, provider: "tiktok" },
    });
    await expect(
      readSourceWithOfflineCache(
        requestFor(wrong),
        projectId,
        sourceId,
        target,
        "en",
        signal(),
      ),
    ).rejects.toThrow("does not match");
    const wrongUrl = TranscriptWorkspaceResponseSchema.parse({
      ...cache,
      sourceIdentity: {
        ...identity,
        canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
      },
    });
    await expect(
      readSourceWithOfflineCache(
        requestFor(wrongUrl),
        projectId,
        sourceId,
        target,
        "en",
        signal(),
      ),
    ).rejects.toThrow("does not match");
  });

  it("requires a scoped, exact selected row or saved target", () => {
    expect(target).toEqual({
      projectId,
      catalogVideoId: sourceId,
      providerMediaId: media,
      canonicalUrl,
    });
    expect(
      offlineVideoTarget(projectId, sourceId, undefined, undefined),
    ).toBeUndefined();
    expect(
      offlineVideoTarget(other, sourceId, source, undefined),
    ).toBeUndefined();
    expect(
      offlineVideoTarget(projectId, other, source, undefined),
    ).toBeUndefined();
    expect(
      offlineVideoTarget(
        projectId,
        sourceId,
        { ...source, kind: "offline" },
        undefined,
      ),
    ).toBeUndefined();
    expect(
      offlineVideoTarget(projectId, sourceId, source, {
        kind: "keyword",
        intentId: "exact",
        projectId,
        sourceId,
        providerMediaId: media,
        canonicalUrl,
        seekMs: 0,
        timingPrecision: "cue",
        trackId: transcript.track.id,
        transcriptVersionId: version,
        aliasPhrase: "look",
      }),
    ).toEqual({ ...target, transcriptVersionId: version });
  });

  it("rejects superseded navigation targets even when a selected row is still present", () => {
    const navigationTarget = {
      kind: "keyword" as const,
      intentId: "superseded",
      projectId,
      sourceId,
      providerMediaId: media,
      canonicalUrl,
      seekMs: 0,
      timingPrecision: "cue" as const,
      trackId: transcript.track.id,
      transcriptVersionId: version,
      aliasPhrase: "look",
    };
    for (const mismatch of [{ projectId: other }, { sourceId: other }]) {
      expect(
        offlineVideoTarget(projectId, sourceId, source, {
          ...navigationTarget,
          ...mismatch,
        }),
      ).toBeUndefined();
      expect(
        offlineVideoTarget(projectId, sourceId, undefined, {
          ...navigationTarget,
          ...mismatch,
        }),
      ).toBeUndefined();
    }
    // Isolate provider and canonical URL independently so a second mismatch
    // cannot mask a missing guard in either comparison.
    for (const mismatch of [
      { providerMediaId: "abcdefghijk" },
      { canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk" },
    ]) {
      expect(
        offlineVideoTarget(projectId, sourceId, source, {
          ...navigationTarget,
          ...mismatch,
        }),
      ).toBeUndefined();
    }
    expect(
      offlineVideoTarget(projectId, sourceId, source, navigationTarget),
    ).toEqual({ ...target, transcriptVersionId: version });
  });

  it("uses only the exact broker GET and projects no publication or write authority", async () => {
    const request = requestFor(cache);
    const currentSignal = signal();
    await expect(
      readSourceWithOfflineCache(
        request,
        projectId,
        sourceId,
        target,
        "en",
        currentSignal,
      ),
    ).resolves.toEqual({
      kind: "offline",
      cache: {
        transcriptVersionId: version,
        transcript,
        preferredUnavailable: false,
      },
    });
    expect(request.mock.calls).toEqual([
      [
        `/api/projects/${projectId}/sources/${sourceId}`,
        { signal: currentSignal },
        undefined,
      ],
      [
        `/api/projects/${projectId}/videos/${sourceId}/transcript?preferredLanguage=en`,
        { signal: currentSignal },
        "local",
      ],
    ]);
  });

  it("does not consult the local broker for an online source", async () => {
    const request = vi
      .fn<ResearchRequest>()
      .mockResolvedValue(Response.json(source));
    await expect(
      readSourceWithOfflineCache(
        request,
        projectId,
        sourceId,
        target,
        "en",
        signal(),
      ),
    ).resolves.toEqual({ kind: "online", source });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([401, 403, 404, 500])(
    "refuses cloud status %s without a local read",
    async (status) => {
      const request = requestFor(cache, status);
      await expect(
        readSourceWithOfflineCache(
          request,
          projectId,
          sourceId,
          target,
          "en",
          signal(),
        ),
      ).rejects.toThrow();
      expect(request).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ["project", { ...cache, projectId: other }],
    ["catalog", { ...cache, catalogVideoId: other }],
    [
      "provider",
      (() => {
        const otherTranscript = normalizeTranscriptFixture({
          ...fixture,
          track: { ...fixture.track, videoId: "abcdefghijk" },
        });
        return TranscriptWorkspaceResponseSchema.parse({
          ...cache,
          youtubeVideoId: "abcdefghijk",
          original: otherTranscript,
          english: otherTranscript,
          preferred: {
            state: "ready",
            source: "original",
            transcript: otherTranscript,
          },
        });
      })(),
    ],
    ["missing", null],
    ["active", { ...cache, catalogState: "active_verified" }],
    ["unverified", { ...cache, source: "shared-store" }],
  ])("refuses %s receipt", async (_name, payload) => {
    await expect(
      readSourceWithOfflineCache(
        requestFor(payload),
        projectId,
        sourceId,
        target,
        "en",
        signal(),
      ),
    ).rejects.toThrow();
  });

  it("refuses configuration failures and missing selection without consulting the broker", async () => {
    const request = requestFor(cache);
    request.mockResolvedValueOnce(
      Response.json(
        {
          error: {
            code: "configuration_required",
            message: "Unavailable configuration",
            retryable: false,
          },
        },
        { status: 503 },
      ),
    );
    await expect(
      readSourceWithOfflineCache(
        request,
        projectId,
        sourceId,
        target,
        "en",
        signal(),
      ),
    ).rejects.toThrow();
    await expect(
      readSourceWithOfflineCache(
        request,
        projectId,
        sourceId,
        undefined,
        "en",
        signal(),
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
    expect(
      request.mock.calls.every(([, , endpoint]) => endpoint !== "local"),
    ).toBe(true);
  });

  it("retains only verified English when the requested preferred language is unavailable", async () => {
    const unavailable = TranscriptWorkspaceResponseSchema.parse({
      ...cache,
      preferred: { state: "needs_translation", targetLanguage: "es" },
    });
    await expect(
      readSourceWithOfflineCache(
        requestFor(unavailable),
        projectId,
        sourceId,
        target,
        "es",
        signal(),
      ),
    ).resolves.toEqual({
      kind: "offline",
      cache: {
        transcriptVersionId: version,
        transcript,
        preferredUnavailable: true,
      },
    });
  });

  it("refuses an independently pinned version mismatch and wrong preferred language", async () => {
    await expect(
      readSourceWithOfflineCache(
        requestFor(cache),
        projectId,
        sourceId,
        { ...target, transcriptVersionId: other },
        "en",
        signal(),
      ),
    ).rejects.toThrow();
    await expect(
      readSourceWithOfflineCache(
        requestFor(cache),
        projectId,
        sourceId,
        target,
        "es",
        signal(),
      ),
    ).rejects.toThrow();
  });

  it("does not resurrect an authoritative refusal on a subsequent outage", async () => {
    const request = requestFor(cache);
    request.mockResolvedValueOnce(failure(403));
    const read = createScopedSourceReader(
      request,
      projectId,
      sourceId,
      target,
      "en",
    );
    await expect(read(signal())).rejects.toThrow();
    await expect(read(signal())).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
    expect(
      request.mock.calls.every(([, , endpoint]) => endpoint !== "local"),
    ).toBe(true);
  });

  it("does not resurrect a local account access refusal on a later outage", async () => {
    const request = requestFor(cache);
    request
      .mockResolvedValueOnce(failure(503))
      .mockResolvedValueOnce(failure(403));
    const read = createScopedSourceReader(
      request,
      projectId,
      sourceId,
      target,
      "en",
    );
    await expect(read(signal())).rejects.toThrow();
    await expect(read(signal())).rejects.toThrow();
    expect(
      request.mock.calls.filter(([, , endpoint]) => endpoint === "local"),
    ).toHaveLength(1);
  });

  it("invalidates eligibility after the online receipt identifies a different video", async () => {
    const request = requestFor(cache);
    request.mockResolvedValueOnce(
      Response.json({
        ...source,
        sourceIdentity: {
          ...source.sourceIdentity,
          providerMediaId: "abcdefghijk",
          canonicalUrl: "https://www.youtube.com/watch?v=abcdefghijk",
        },
      }),
    );
    const read = createScopedSourceReader(
      request,
      projectId,
      sourceId,
      target,
      "en",
    );
    await expect(read(signal())).resolves.toMatchObject({ kind: "online" });
    await expect(read(signal())).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("revokes offline eligibility when the admitted playback identity is refused", async () => {
    const request = requestFor(cache);
    request.mockResolvedValueOnce(Response.json(source));
    const read = createScopedSourceReader(
      request,
      projectId,
      sourceId,
      target,
      "en",
      () => {
        throw new ResearchScopeError(
          "The admitted source could not be verified.",
        );
      },
      true,
    );
    await expect(read(signal())).rejects.toThrow("could not be verified");
    await expect(read(signal())).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(2);
    expect(
      request.mock.calls.every(([, , endpoint]) => endpoint !== "local"),
    ).toBe(true);
  });

  it("discards a broker response even if the transport ignores cancellation", async () => {
    const controller = new AbortController();
    let release!: (response: Response) => void;
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const request = vi
      .fn<ResearchRequest>()
      .mockImplementation(async (_path, _init, endpoint) => {
        if (endpoint !== "local") return failure(503);
        return new Promise<Response>((resolve) => {
          release = resolve;
          started();
        });
      });
    const pending = readSourceWithOfflineCache(
      request,
      projectId,
      sourceId,
      target,
      "en",
      controller.signal,
    );
    await began;
    controller.abort();
    release(Response.json(cache));
    await expect(pending).rejects.toThrow();
  });

  it("never starts a broker read after the cloud response is canceled", async () => {
    const controller = new AbortController();
    const canceled = new Error("superseded cloud read");
    const request = vi.fn<ResearchRequest>().mockImplementation(async () => {
      controller.abort(canceled);
      return failure(503);
    });
    await expect(
      readSourceWithOfflineCache(
        request,
        projectId,
        sourceId,
        target,
        "en",
        controller.signal,
      ),
    ).rejects.toBe(canceled);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("preserves cancellation instead of turning a late broker failure into a scope refusal", async () => {
    const controller = new AbortController();
    const canceled = new Error("superseded broker read");
    const request = requestFor(cache);
    request
      .mockResolvedValueOnce(failure(503))
      .mockImplementationOnce(async () => {
        controller.abort(canceled);
        throw new Error("late transport failure");
      });
    const read = createScopedSourceReader(
      request,
      projectId,
      sourceId,
      target,
      "en",
    );
    await expect(read(controller.signal)).rejects.toBe(canceled);
    await expect(read(signal())).resolves.toMatchObject({ kind: "offline" });
    expect(
      request.mock.calls.filter(([, , endpoint]) => endpoint === "local"),
    ).toHaveLength(2);
  });
});

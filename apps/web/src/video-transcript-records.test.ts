import { fakeOpeningClock } from "./test-support/opening-clock.ts";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProjectKeywordCatalogSchema,
  PublishedEnglishTranscriptSchema,
} from "@research-video/contracts";

import {
  processingItem,
  processingWorklistItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import {
  deferred,
  renderRecordHook,
} from "./test-support/render-record-hook.ts";
import {
  desktopPreferredEvidencePolicy,
  useProjectKeywords,
  useVideoTranscript,
} from "./video-transcript-records.ts";

const id = (n: number) =>
  "11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0");
const project = id(1);
const actor = {
  userId: id(2),
  handle: "fixture",
  displayName: "Fixture Member",
};
const time = "2026-11-19T12:00:00.000Z";
const first = "fixture/a?b";
const second = "second-video";
const base = `/api/projects/${project}`;
const keywordsPath = base + "/keywords";
const transcriptPath = (mediaId: string) =>
  base +
  "/transcripts/clip-evidence/" +
  encodeURIComponent(mediaId) +
  "?form=compact";

function publication(
  videoId: string,
  text: string,
  kind: "english" | "original" = "english",
) {
  const publication = PublishedEnglishTranscriptSchema.parse({
    transcriptVersionId: id(40),
    transcript: {
      track: {
        id: id(41),
        videoId,
        language: "en",
        kind,
        source: "fixture",
        provider: "fixture",
        timingPrecision: "cue",
        schemaVersion: 1,
        contentSha256: "0".repeat(64),
        version: 1,
      },
      segments: [
        {
          id: id(42),
          trackId: id(41),
          ordinal: 0,
          startMs: 1000,
          endMs: 2500,
          text,
        },
      ],
      tokens: [],
    },
  });
  return {
    ...publication,
    preferredLanguage: "en",
    english: publication.transcript,
    original: publication.transcript,
  };
}

function receipt({
  transcript: _transcript,
  ...snapshot
}: ReturnType<typeof publication>) {
  return snapshot;
}

/** The video's own language, kept while nobody has asked for English (#817). */
const isOriginalRead = (path: string) =>
  path.startsWith(base + "/transcripts/original/");
const versionPath = (mediaId: string) =>
  base + "/transcripts/clip-evidence-version/" + encodeURIComponent(mediaId);
const versionReads = (request: {
  mock: { calls: Parameters<ResearchRequest>[] };
}) =>
  request.mock.calls.filter(([path]) =>
    path.startsWith(base + "/transcripts/clip-evidence-version/"),
  );
/** Every read except the original's, so version checks count too. */
const textReads = (request: {
  mock: { calls: Parameters<ResearchRequest>[] };
}) => request.mock.calls.filter(([path]) => !isOriginalRead(path));

function keyword(n: number, label: string, enabled: boolean) {
  return {
    id: id(n),
    projectId: project,
    label,
    enabled,
    version: 1,
    createdBy: actor,
    createdAt: time,
    updatedAt: time,
    matchCount: 0,
    sourceCount: 0,
    aliases: [
      {
        id: id(n + 100),
        projectId: project,
        keywordId: id(n),
        language: "en",
        phrase: label,
        normalizedPhrase: label.toLowerCase(),
        enabled: true,
        version: 1,
        createdBy: actor,
        createdAt: time,
        updatedAt: time,
      },
    ],
  };
}

function catalog(
  keywords = [
    keyword(50, "Zebra", true),
    keyword(51, "Disabled", false),
    keyword(52, "Apple", true),
  ],
) {
  return ProjectKeywordCatalogSchema.parse({
    projectId: project,
    keywordSetVersion: 1,
    counts: {
      updating: false,
      pendingSourceCount: 0,
      failedSourceCount: 0,
      notCurrentSourceCount: 0,
      countedSourceCount: 0,
    },
    phraseConflicts: [],
    suggestions: [],
    keywords,
  });
}

// The keyword itself always matches, whatever the transcript's language.
const anyLanguage = (phrase: string) => ({ phrase, language: "mul" });

function apiError(status: number, message: string) {
  return Response.json(
    { error: { code: "fixture_error", message, retryable: false } },
    { status },
  );
}

let cleanup: (() => Promise<void>) | undefined;
let consoleError: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  consoleError = vi.spyOn(console, "error");
  vi.stubGlobal(
    "fetch",
    vi.fn(() => {
      throw new Error("Unexpected real fetch");
    }),
  );
});
afterEach(async () => {
  try {
    await cleanup?.();
    expect(consoleError).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  } finally {
    cleanup = undefined;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

type Props = { mediaId: string | undefined; refresh: number };
async function video(
  request: ResearchRequest,
  mediaId: string | undefined = first,
) {
  const hook = await renderRecordHook(
    (props: Props) =>
      useVideoTranscript(request, project, props.mediaId, props.refresh),
    { mediaId, refresh: 0 },
  );
  cleanup = hook.unmount;
  return hook;
}

async function keywords(request: ResearchRequest, enabled: boolean) {
  const hook = await renderRecordHook(
    (props: { enabled: boolean; refresh: number }) =>
      useProjectKeywords(request, project, props.enabled, props.refresh),
    { enabled, refresh: 0 },
  );
  cleanup = hook.unmount;
  return hook;
}

function expectReady(
  load: ReturnType<typeof useVideoTranscript>["load"],
  published: ReturnType<typeof publication>,
  words: string[],
) {
  expect(load.state).toBe("ready");
  if (load.state !== "ready") throw new Error("Expected a ready transcript");
  expect(load.transcript).toEqual(published.transcript);
  expect(load.text.W.map((word) => word.t)).toEqual(words);
  expect(load.text.W[0]).toMatchObject({
    s: 1,
    e: 2.5,
    boundary: { segmentId: id(42) },
  });
  expect(load.text.wordTimed).toBe(false);
}

describe("useVideoTranscript", () => {
  it("reads the encoded provider media ID, projects cue text, and preserves enabled keyword order", async () => {
    const published = publication(first, "Synthetic words");
    const pending = deferred<Response>();
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === keywordsPath) return Response.json(catalog());
      if (path === transcriptPath(first)) return pending.promise;
      if (isOriginalRead(path)) return apiError(404, "No original kept");
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await video(request);
    try {
      expect(hook.current.load).toEqual({ state: "loading" });
      expect(hook.current.keywords).toEqual([
        anyLanguage("Zebra"),
        anyLanguage("Apple"),
      ]);
      expect(textReads(request)).toHaveLength(2);
      expect(request).toHaveBeenCalledWith(
        base + "/transcripts/clip-evidence/fixture%2Fa%3Fb?form=compact",
        { signal: expect.any(AbortSignal) },
        undefined,
      );
      expect(request).toHaveBeenCalledWith(
        keywordsPath,
        { signal: expect.any(AbortSignal) },
        undefined,
      );
      await act(async () => pending.resolve(Response.json(receipt(published))));
      expectReady(hook.current.load, published, ["Synthetic", "words"]);
    } finally {
      await act(async () => pending.resolve(Response.json(receipt(published))));
    }
  });

  it("wakes only a pending source and stops after its publication arrives", async () => {
    vi.useFakeTimers();
    try {
      let ready = false;
      const published = publication("M7lc1UVf-VE", "Finished captions");
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path.startsWith(base + "/worklist?"))
          return Response.json({
            items: [
              processingWorklistItem(project, processingItem(id(3), id(4))),
            ],
            total: 1,
          });
        if (path === transcriptPath("M7lc1UVf-VE"))
          return ready
            ? Response.json(receipt(published))
            : apiError(404, "Not published");
        if (isOriginalRead(path)) return apiError(404, "No original kept");
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        () => useVideoTranscript(request, project, "M7lc1UVf-VE", 0, id(3)),
        undefined,
      );
      cleanup = hook.unmount;
      expect(hook.current.load.state).toBe("pending");
      expect(
        desktopPreferredEvidencePolicy(hook.current.evidenceLoad, "en", "en"),
      ).toEqual({ state: "checking" });
      ready = true;
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expectReady(hook.current.load, published, ["Finished", "captions"]);
      expect(hook.current.evidenceLoad).toEqual(hook.current.load);
      expect(
        desktopPreferredEvidencePolicy(hook.current.evidenceLoad, "en", "en"),
      ).toEqual({ state: "required", language: "en" });
      const reads = textReads(request).length;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(textReads(request)).toHaveLength(reads);
    } finally {
      await cleanup?.();
      vi.useRealTimers();
    }
  });

  it.each([
    "failed",
    "blocked",
    "canceled",
    "needs_language_confirmation",
    "not_requested",
    "refused",
  ] as const)(
    "stops pending completion on %s without retaining a misleading pending pill",
    async (terminal) => {
      vi.useFakeTimers();
      try {
        let finished = false;
        const media = "M7lc1UVf-VE";
        const work = processingWorklistItem(
          project,
          processingItem(id(3), id(4)),
        );
        const request = vi.fn<ResearchRequest>(async (path) => {
          if (path === keywordsPath) return Response.json(catalog());
          if (path.startsWith(base + "/worklist?"))
            return Response.json({
              items: [
                {
                  ...work,
                  processing: {
                    ...work.processing,
                    state: finished ? terminal : "transcribing",
                  },
                },
              ],
              total: 1,
            });
          if (path === transcriptPath(media)) {
            if (finished && terminal === "refused")
              return apiError(403, "Access refused");
            return apiError(404, "Not published");
          }
          if (isOriginalRead(path)) return apiError(404, "No original kept");
          throw new Error(`Unexpected request: ${path}`);
        });
        const hook = await renderRecordHook(
          () => useVideoTranscript(request, project, media, 0, id(3)),
          undefined,
        );
        cleanup = hook.unmount;
        expect(hook.current.load.state).toBe("pending");
        finished = true;
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
        expect(hook.current.load.state).toBe(
          terminal === "not_requested"
            ? "unavailable"
            : terminal === "refused"
              ? "error"
              : "terminal",
        );
        const reads = textReads(request).length;
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(textReads(request)).toHaveLength(reads);
      } finally {
        await cleanup?.();
        vi.useRealTimers();
      }
    },
  );

  it("shows a kept foreign original for reading, never as clip evidence", async () => {
    const media = "M7lc1UVf-VE";
    const english = publication(media, "Finished captions").english;
    const original = {
      ...english,
      track: { ...english.track, language: "ko", kind: "original" as const },
    };
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === keywordsPath) return Response.json(catalog());
      if (path === transcriptPath(media)) return apiError(404, "Not published");
      if (isOriginalRead(path)) return Response.json(original);
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await renderRecordHook(
      () => useVideoTranscript(request, project, media, 0, id(3)),
      undefined,
    );
    cleanup = hook.unmount;
    expect(hook.current.load).toMatchObject({
      state: "ready",
      foreign: true,
      transcript: { track: { language: "ko" } },
    });
    expect(hook.current.evidenceLoad).toEqual({ state: "unavailable" });
    expect(
      desktopPreferredEvidencePolicy(hook.current.evidenceLoad, "en", "ko"),
    ).toEqual({ state: "required", language: "en" });
  });

  it.each(["different-media", "different-provider"] as const)(
    "rejects a mismatched source receipt (%s) and does not wake",
    async (mismatch) => {
      vi.useFakeTimers();
      try {
        const work = processingWorklistItem(
          project,
          processingItem(id(3), id(4)),
        );
        if (mismatch === "different-provider") {
          work.video.sourceIdentity = {
            schemaVersion: 1,
            provider: "tiktok",
            providerMediaId: work.video.youtubeVideoId,
            canonicalUrl: work.video.canonicalUrl,
          };
        }
        const request = vi.fn<ResearchRequest>(async (path) => {
          if (path === keywordsPath) return Response.json(catalog());
          if (path.startsWith(base + "/worklist?"))
            return Response.json({ items: [work], total: 1 });
          return apiError(404, "Not published");
        });
        const hook = await renderRecordHook(
          () =>
            useVideoTranscript(
              request,
              project,
              mismatch === "different-media"
                ? first
                : work.video.youtubeVideoId,
              0,
              id(3),
            ),
          undefined,
        );
        cleanup = hook.unmount;
        expect(hook.current.load).toEqual({
          state: "error",
          message: "Processing does not match this source.",
        });
        const reads = textReads(request).length;
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(textReads(request)).toHaveLength(reads);
      } finally {
        await cleanup?.();
        vi.useRealTimers();
      }
    },
  );

  it("ignores a late completion after switching catalog sources with the same media ID", async () => {
    vi.useFakeTimers();
    const late = deferred<Response>();
    try {
      const media = "M7lc1UVf-VE";
      const work = processingWorklistItem(
        project,
        processingItem(id(3), id(4)),
      );
      const next = publication(media, "Replacement words");
      let reads = 0;
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path.startsWith(base + "/worklist?"))
          return Response.json({ items: [work], total: 1 });
        if (path === transcriptPath(media)) {
          reads++;
          if (reads === 1) return apiError(404, "Not published");
          if (reads === 2) return late.promise;
          return Response.json(receipt(next));
        }
        if (isOriginalRead(path)) return apiError(404, "No original kept");
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        (source: string) =>
          useVideoTranscript(request, project, media, 0, source),
        id(3),
      );
      cleanup = hook.unmount;
      expect(hook.current.load.state).toBe("pending");
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      const prior = request.mock.calls.filter(
        ([path]) => path === transcriptPath(media),
      )[1]?.[1]?.signal;
      expect(prior?.aborted).toBe(false);
      await hook.rerender(id(5));
      expect(prior?.aborted).toBe(true);
      expectReady(hook.current.load, next, ["Replacement", "words"]);
      await act(async () =>
        late.resolve(Response.json(receipt(publication(media, "Stale words")))),
      );
      expectReady(hook.current.load, next, ["Replacement", "words"]);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(reads).toBe(3);
    } finally {
      await cleanup?.();
      vi.useRealTimers();
    }
  });

  it("does not start completion reads for a different catalog source sharing the media ID", async () => {
    vi.useFakeTimers();
    try {
      const work = processingWorklistItem(
        project,
        processingItem(id(3), id(4)),
      );
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path.startsWith(base + "/worklist?"))
          return Response.json({ items: [work], total: 1 });
        return apiError(404, "Not published");
      });
      const hook = await renderRecordHook(
        () => useVideoTranscript(request, project, "M7lc1UVf-VE", 0, id(5)),
        undefined,
      );
      cleanup = hook.unmount;
      expect(hook.current.load.state).toBe("unavailable");
      const reads = textReads(request).length;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(textReads(request)).toHaveLength(reads);
    } finally {
      await cleanup?.();
      vi.useRealTimers();
    }
  });

  it("rechecks once if the worklist becomes ready between the first 404 and the status read", async () => {
    const media = "M7lc1UVf-VE";
    const published = publication(media, "Race resolved");
    const work = processingWorklistItem(project, processingItem(id(3), id(4)));
    let reads = 0;
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === keywordsPath) return Response.json(catalog());
      if (path.startsWith(base + "/worklist?"))
        return Response.json({
          items: [
            {
              ...work,
              activeTranscriptVersionId: published.transcriptVersionId,
            },
          ],
          total: 1,
        });
      if (path === transcriptPath(media))
        return ++reads === 1
          ? apiError(404, "Not published")
          : Response.json(receipt(published));
      if (isOriginalRead(path)) return apiError(404, "No original kept");
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await renderRecordHook(
      () => useVideoTranscript(request, project, media, 0, id(3)),
      undefined,
    );
    cleanup = hook.unmount;
    expectReady(hook.current.load, published, ["Race", "resolved"]);
    expect(reads).toBe(2);
  });

  it("does not read status or poll a ready publication even with a source ID", async () => {
    vi.useFakeTimers();
    try {
      const published = publication(first, "Already ready");
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path === transcriptPath(first))
          return Response.json(receipt(published));
        if (isOriginalRead(path)) return apiError(404, "No original kept");
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        () => useVideoTranscript(request, project, first, 0, id(3)),
        undefined,
      );
      cleanup = hook.unmount;
      expectReady(hook.current.load, published, ["Already", "ready"]);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(textReads(request)).toHaveLength(2);
      expect(versionReads(request)).toHaveLength(0);
    } finally {
      await cleanup?.();
      vi.useRealTimers();
    }
  });

  it("does not read either endpoint without a provider media ID", async () => {
    const request = vi.fn<ResearchRequest>(async () => {
      throw new Error("Unexpected request");
    });
    const hook = await renderRecordHook(
      () => useVideoTranscript(request, project, undefined, 0),
      undefined,
    );
    cleanup = hook.unmount;
    expect(request).not.toHaveBeenCalled();
    expect(hook.current).toEqual({
      load: { state: "loading" },
      evidenceLoad: { state: "loading" },
      distrust: expect.any(Function),
      keywords: [],
    });
  });

  it.each([
    {
      name: "404",
      respond: () => apiError(404, "Not published"),
      expected: { state: "unavailable" },
    },
    {
      name: "non-404 API failure",
      respond: () => apiError(500, "Fixture read failed"),
      // The reader keeps asking after an outage, and says so.
      expected: {
        state: "error",
        message: "Fixture read failed",
        retrying: true,
      },
    },
    {
      name: "malformed successful publication",
      respond: () => Response.json({ transcript: {} }),
      expected: { state: "error", message: "Unable to load Research records." },
    },
    {
      name: "wrong video",
      respond: () => Response.json(receipt(publication(second, "Wrong video"))),
      expected: {
        state: "error",
        message: "The published transcript is for another video.",
      },
    },
    {
      name: "wrong track kind",
      respond: () =>
        Response.json(
          receipt(publication(first, "Original words", "original")),
        ),
      expected: {
        state: "error",
        message: "The published transcript is for another video.",
      },
    },
  ])(
    "handles $name independently of keywords",
    async ({ respond, expected }) => {
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path === transcriptPath(first)) return respond();
        if (isOriginalRead(path)) return apiError(404, "No original kept");
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await video(request);
      expect(hook.current.load).toEqual(expected);
      expect(hook.current.keywords).toEqual([
        anyLanguage("Zebra"),
        anyLanguage("Apple"),
      ]);
      expect(textReads(request)).toHaveLength(2);
    },
  );

  it.each(["failure", "empty"] as const)(
    "retains the ready transcript with keyword %s",
    async (result) => {
      const published = publication(first, "Synthetic words");
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath)
          return result === "failure"
            ? apiError(500, "Keywords unavailable")
            : Response.json(catalog([]));
        if (path === transcriptPath(first))
          return Response.json(receipt(published));
        if (isOriginalRead(path)) return apiError(404, "No original kept");
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await video(request);
      expectReady(hook.current.load, published, ["Synthetic", "words"]);
      expect(hook.current.keywords).toEqual([]);
      expect(textReads(request)).toHaveLength(2);
    },
  );

  it.each(["success", "rejection"] as const)(
    "aborts the old source and ignores late %s after the replacement is ready",
    async (outcome) => {
      const old = deferred<Response>();
      const next = deferred<Response>();
      const oldPublication = publication(first, "Old words");
      const newPublication = publication(second, "New words");
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path === transcriptPath(first)) return old.promise;
        if (path === transcriptPath(second)) return next.promise;
        if (isOriginalRead(path)) return apiError(404, "No original kept");
        throw new Error(`Unexpected request: ${path}`);
      });
      const signalFor = (path: string) =>
        request.mock.calls.find(([requested]) => requested === path)?.[1]
          ?.signal;
      const hook = await video(request);
      try {
        expect(hook.current.load).toEqual({ state: "loading" });
        const oldSignal = signalFor(transcriptPath(first));
        expect(oldSignal).toBeInstanceOf(AbortSignal);
        expect(oldSignal?.aborted).toBe(false);
        await hook.rerender({ mediaId: second, refresh: 0 });
        expect(oldSignal?.aborted).toBe(true);
        const newSignal = signalFor(transcriptPath(second));
        expect(newSignal).toBeInstanceOf(AbortSignal);
        expect(newSignal).not.toBe(oldSignal);
        expect(newSignal?.aborted).toBe(false);
        expect(hook.current.load).toEqual({ state: "loading" });
        await act(async () =>
          next.resolve(Response.json(receipt(newPublication))),
        );
        expectReady(hook.current.load, newPublication, ["New", "words"]);
        await act(async () => {
          if (outcome === "success")
            old.resolve(Response.json(receipt(oldPublication)));
          else old.reject(new Error("Old request failed"));
        });
        expectReady(hook.current.load, newPublication, ["New", "words"]);
        expect(hook.current.keywords).toEqual([
          anyLanguage("Zebra"),
          anyLanguage("Apple"),
        ]);
        expect(
          request.mock.calls.filter(([path]) => path === keywordsPath),
        ).toHaveLength(1);
        expect(textReads(request)).toHaveLength(3);
      } finally {
        await act(async () => {
          old.resolve(Response.json(receipt(oldPublication)));
          next.resolve(Response.json(receipt(newPublication)));
        });
      }
    },
  );

  it("does not apply a late publication for the same provider ID in the former project", async () => {
    const otherProject = id(99);
    const old = deferred<Response>();
    const next = publication(first, "New project words");
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path.endsWith("/keywords")) return Response.json(catalog([]));
      if (path === transcriptPath(first)) return old.promise;
      if (
        path ===
        `/api/projects/${otherProject}/transcripts/clip-evidence/${encodeURIComponent(first)}?form=compact`
      )
        return Response.json(receipt(next));
      if (isOriginalRead(path)) return apiError(404, "No original kept");
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await renderRecordHook(
      (scope: string) => useVideoTranscript(request, scope, first, 0),
      project,
    );
    cleanup = hook.unmount;
    const prior = request.mock.calls.find(
      ([path]) => path === transcriptPath(first),
    )?.[1]?.signal;
    expect(prior?.aborted).toBe(false);
    await hook.rerender(otherProject);
    expect(prior?.aborted).toBe(true);
    expectReady(hook.current.load, next, ["New", "project", "words"]);
    await act(async () =>
      old.resolve(
        Response.json(receipt(publication(first, "Old private words"))),
      ),
    );
    expectReady(hook.current.load, next, ["New", "project", "words"]);
  });

  it("retains review text but refuses desktop evidence after a failed refresh", async () => {
    const published = publication(first, "Previously verified words");
    let fail = false;
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === keywordsPath) return Response.json(catalog());
      if (path === transcriptPath(first))
        return fail
          ? apiError(503, "Publication unavailable")
          : Response.json(receipt(published));
      if (isOriginalRead(path)) return apiError(404, "No original kept");
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await video(request);
    expect(hook.current.evidenceLoad).toEqual(hook.current.load);
    fail = true;
    await hook.rerender({ mediaId: first, refresh: 1 });
    expect(hook.current.load.state).toBe("ready");
    expect(hook.current.evidenceLoad).toEqual({
      state: "error",
      message: "Publication unavailable",
    });
    expect(
      desktopPreferredEvidencePolicy(hook.current.evidenceLoad, "en", "en"),
    ).toEqual({ state: "checking" });
    fail = false;
    await hook.rerender({ mediaId: first, refresh: 2 });
    expect(hook.current.evidenceLoad).toEqual(hook.current.load);
    expect(hook.current.evidenceLoad.state).toBe("ready");
  });

  it("refreshes both reads and replaces the transcript and keywords", async () => {
    const initial = publication(first, "Initial words");
    const refreshed = publication(first, "Refreshed words");
    let generation = 0;
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === keywordsPath)
        return Response.json(
          generation ? catalog([keyword(55, "Updated", true)]) : catalog(),
        );
      if (path === transcriptPath(first))
        return Response.json(receipt(generation ? refreshed : initial));
      if (isOriginalRead(path)) return apiError(404, "No original kept");
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await video(request);
    expectReady(hook.current.load, initial, ["Initial", "words"]);
    expect(hook.current.keywords).toEqual([
      anyLanguage("Zebra"),
      anyLanguage("Apple"),
    ]);
    generation++;
    await hook.rerender({ mediaId: first, refresh: 1 });
    expectReady(hook.current.load, refreshed, ["Refreshed", "words"]);
    expect(hook.current.keywords).toEqual([anyLanguage("Updated")]);
    expect(
      textReads(request)
        .map(([path]) => path)
        .sort(),
    ).toEqual(
      [
        keywordsPath,
        transcriptPath(first),
        keywordsPath,
        // The refresh asks for the version first. This server cannot say.
        versionPath(first),
        transcriptPath(first),
      ].sort(),
    );
  });
});

describe("a project refresh while the transcript is open (#694)", () => {
  const base40 = {
    transcriptVersionId: id(40),
    preferredLanguage: "en",
    translationVersionIds: [] as string[],
  };
  function server() {
    const state = {
      published: receipt(publication(first, "Initial words")) as unknown,
      version: (() => Response.json(base40)) as () => Response,
      evidence: undefined as (() => Response) | undefined,
    };
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path === keywordsPath) return Response.json(catalog());
      if (path === versionPath(first)) return state.version();
      if (path === transcriptPath(first))
        return state.evidence?.() ?? Response.json(state.published);
      if (isOriginalRead(path)) return apiError(404, "No original kept");
      throw new Error(`Unexpected request: ${path}`);
    });
    const downloads = () =>
      request.mock.calls.filter(([path]) => path === transcriptPath(first))
        .length;
    return { state, request, downloads };
  }
  const words = (hook: Awaited<ReturnType<typeof video>>) =>
    hook.current.load.state === "ready"
      ? hook.current.load.text.W.map((word) => word.t).join(" ")
      : hook.current.load.state;

  it("keeps the same validated transcript when only a clip was logged", async () => {
    const { request, downloads } = server();
    const hook = await video(request);
    const load = hook.current.load;
    expect(request.mock.calls.some(([p]) => p === versionPath(first))).toBe(
      false,
    );
    for (const refresh of [1, 2]) {
      await hook.rerender({ mediaId: first, refresh });
      expect(hook.current.load).toBe(load);
      expect(hook.current.evidenceLoad).toBe(load);
    }
    expect(downloads()).toBe(1);
    expect(
      request.mock.calls.filter(([p]) => p === versionPath(first)),
    ).toHaveLength(2);
  });

  it.each([
    ["a correction or new word timing", { transcriptVersionId: id(60) }],
    ["a newly published translation", { translationVersionIds: [id(61)] }],
    ["another preferred language", { preferredLanguage: "es" }],
  ])("downloads again after %s", async (_name, change) => {
    const { state, request, downloads } = server();
    const hook = await video(request);
    state.version = () => Response.json({ ...base40, ...change });
    state.published = receipt(publication(first, "Changed words"));
    await hook.rerender({ mediaId: first, refresh: 1 });
    expect(downloads()).toBe(2);
    expect(words(hook)).toBe("Changed words");
  });

  it("downloads again while the held publication lacks its original", async () => {
    const { state, request, downloads } = server();
    const { original: _original, ...partial } = receipt(
      publication(first, "Partial words"),
    );
    state.published = partial;
    const hook = await video(request);
    state.published = receipt(publication(first, "Complete words"));
    await hook.rerender({ mediaId: first, refresh: 1 });
    expect(downloads()).toBe(2);
    expect(words(hook)).toBe("Complete words");
  });

  it.each([
    ["fails", () => apiError(503, "Unavailable")],
    ["is missing on an older server", () => apiError(404, "No route")],
    ["is malformed", () => Response.json({ transcriptVersionId: id(40) })],
  ])("downloads again when the version read %s", async (_name, version) => {
    const { state, request, downloads } = server();
    const hook = await video(request);
    state.version = version;
    state.published = receipt(publication(first, "Current words"));
    await hook.rerender({ mediaId: first, refresh: 1 });
    expect(downloads()).toBe(2);
    expect(words(hook)).toBe("Current words");
  });

  it("still validates a changed download, and never falls back to the old text", async () => {
    const { state, request } = server();
    const hook = await video(request);
    state.version = () =>
      Response.json({ ...base40, transcriptVersionId: id(60) });
    state.evidence = () => Response.json({ transcriptVersionId: id(60) });
    await hook.rerender({ mediaId: first, refresh: 1 });
    expect(hook.current.evidenceLoad.state).toBe("error");
    // The failed read forgot the old publication: no version check can revive it.
    state.version = () => Response.json(base40);
    await hook.rerender({ mediaId: first, refresh: 2 });
    expect(hook.current.evidenceLoad.state).toBe("error");
  });

  it("downloads again after the server refuses the publication, though its version is the same", async () => {
    const { state, request, downloads } = server();
    const hook = await video(request);
    const { original: _original, ...unverifiable } = receipt(
      publication(first, "Initial words"),
    );
    state.published = unverifiable;
    await act(async () => hook.current.distrust());
    expect(words(hook)).toBe("Initial words");
    await hook.rerender({ mediaId: first, refresh: 1 });
    expect(downloads()).toBe(2);
    const { load } = hook.current;
    expect(load.state === "ready" && load.published?.original).toBeUndefined();
  });

  it.each(["same", "changed", "failed"])(
    "ignores a %s version answer that arrives after switching sources",
    async (answer) => {
      const { request, downloads } = server();
      const other = publication(second, "Other words");
      const late = deferred<Response>();
      const fallback = request.getMockImplementation()!;
      request.mockImplementation(async (path, init) =>
        path === versionPath(first)
          ? late.promise
          : path === transcriptPath(second)
            ? Response.json(receipt(other))
            : fallback(path, init),
      );
      const hook = await video(request);
      await hook.rerender({ mediaId: first, refresh: 1 });
      await hook.rerender({ mediaId: second, refresh: 1 });
      expect(words(hook)).toBe("Other words");
      await act(async () =>
        answer === "failed"
          ? late.reject(new Error("Dropped"))
          : late.resolve(
              Response.json({
                ...base40,
                ...(answer === "changed"
                  ? { transcriptVersionId: id(60) }
                  : {}),
              }),
            ),
      );
      expect(words(hook)).toBe("Other words");
      expect(downloads()).toBe(1);
      // Going back reads the first source again rather than trusting old text.
      await hook.rerender({ mediaId: first, refresh: 1 });
      expect(words(hook)).toBe("Initial words");
      expect(downloads()).toBe(2);
    },
  );

  it.each([401, 403, 404])(
    "drops the transcript when access is lost (%i), and downloads it on return",
    async (status) => {
      const { state, request, downloads } = server();
      const hook = await video(request);
      state.version = state.evidence = () => apiError(status, "No access");
      await hook.rerender({ mediaId: first, refresh: 1 });
      expect(hook.current.load.state).toBe(
        status === 404 ? "unavailable" : "error",
      );
      state.version = () => Response.json(base40);
      state.evidence = undefined;
      await hook.rerender({ mediaId: first, refresh: 2 });
      expect(words(hook)).toBe("Initial words");
      expect(downloads()).toBe(3);
    },
  );
});

describe("useProjectKeywords", () => {
  it("does not read while disabled, then loads enabled labels and refreshes", async () => {
    const request = vi.fn<ResearchRequest>(async (path) => {
      if (path !== keywordsPath) throw new Error(`Unexpected request: ${path}`);
      return Response.json(catalog());
    });
    const hook = await keywords(request, false);
    expect(hook.current).toEqual([]);
    expect(request).not.toHaveBeenCalled();
    await hook.rerender({ enabled: true, refresh: 0 });
    expect(hook.current).toEqual([anyLanguage("Zebra"), anyLanguage("Apple")]);
    request.mockResolvedValueOnce(
      Response.json(catalog([keyword(55, "New", true)])),
    );
    await hook.rerender({ enabled: true, refresh: 1 });
    expect(hook.current).toEqual([anyLanguage("New")]);
    request.mockResolvedValueOnce(
      Response.json(catalog([keyword(55, "New", false)])),
    );
    await hook.rerender({ enabled: true, refresh: 2 });
    expect(hook.current).toEqual([]);
    request.mockResolvedValueOnce(
      Response.json(catalog([keyword(55, "New", true)])),
    );
    await hook.rerender({ enabled: true, refresh: 3 });
    expect(hook.current).toEqual([anyLanguage("New")]);
    expect(textReads(request)).toHaveLength(4);
    for (const call of request.mock.calls)
      expect(call).toEqual([
        keywordsPath,
        { signal: expect.any(AbortSignal) },
        undefined,
      ]);
  });

  // A new list on every render would mark up a whole transcript again.
  it("keeps one empty list while no keywords have loaded", async () => {
    const request = vi.fn<ResearchRequest>(async () =>
      Response.json({}, { status: 404 }),
    );
    const hook = await keywords(request, true);
    const first = hook.current;
    expect(first).toEqual([]);
    await hook.rerender({ enabled: true, refresh: 0 });
    expect(hook.current).toBe(first);
  });

  it("reads enabled Also matches phrases for both readers without duplicating the label", async () => {
    const entry = keyword(55, "Canopy", true);
    const alias = (n: number, phrase: string, enabled: boolean) => ({
      ...entry.aliases[0]!,
      id: id(n),
      phrase,
      normalizedPhrase: phrase.toLowerCase(),
      enabled,
    });
    entry.aliases.push(
      alias(156, "tree cover", true),
      alias(157, "TREE COVER", true),
      alias(158, "old phrase", false),
    );
    const disabled = keyword(56, "Disabled", false);
    disabled.aliases[0]!.phrase = "hidden phrase";
    disabled.aliases[0]!.normalizedPhrase = "hidden phrase";
    const request = vi.fn<ResearchRequest>(async () =>
      Response.json(catalog([entry, disabled])),
    );
    const hook = await keywords(request, true);
    expect(hook.current).toEqual([
      anyLanguage("Canopy"),
      { phrase: "tree cover", language: "en" },
    ]);
    entry.aliases[1]!.enabled = false;
    entry.aliases[2]!.enabled = false;
    await hook.rerender({ enabled: true, refresh: 1 });
    expect(hook.current).toEqual([anyLanguage("Canopy")]);
  });

  it("keeps the language with each phrase, and one entry per phrase and language", async () => {
    const entry = keyword(55, "Bread", true);
    const alias = (n: number, phrase: string, language: string) => ({
      ...entry.aliases[0]!,
      id: id(n),
      phrase,
      normalizedPhrase: phrase.toLowerCase(),
      language,
    });
    entry.aliases = [
      alias(155, "Bread", "mul"),
      alias(156, "pan", "es"),
      alias(157, "PAN", "es"),
      alias(158, "pan", "fr"),
    ];
    const hook = await keywords(
      vi.fn<ResearchRequest>(async () => Response.json(catalog([entry]))),
      true,
    );
    expect(hook.current).toEqual([
      anyLanguage("Bread"),
      { phrase: "pan", language: "es" },
      { phrase: "pan", language: "fr" },
    ]);
  });

  it("returns no labels after a failed read", async () => {
    const request = vi.fn<ResearchRequest>(async () =>
      apiError(500, "Keywords unavailable"),
    );
    const hook = await keywords(request, true);
    expect(hook.current).toEqual([]);
    expect(request).toHaveBeenCalledOnce();
  });
});

describe("desktop preferred evidence policy", () => {
  it("does not treat a missing or loading publication as preferred evidence", () => {
    expect(
      desktopPreferredEvidencePolicy({ state: "loading" }, "es", "ro"),
    ).toEqual({ state: "checking" });
    expect(
      desktopPreferredEvidencePolicy(
        { state: "error", message: "refused" },
        "en",
        "en",
      ),
    ).toEqual({ state: "checking" });
    expect(
      desktopPreferredEvidencePolicy({ state: "unavailable" }, "es", "ro"),
    ).toEqual({ state: "required", language: "es" });
    expect(
      desktopPreferredEvidencePolicy({ state: "unavailable" }, "es", undefined),
    ).toEqual({ state: "required", language: "es" });
    expect(
      desktopPreferredEvidencePolicy({ state: "unavailable" }, "en", "en"),
    ).toEqual({ state: "not_required" });
  });
});

it("recovers a transient initial transcript failure on the next second without waiting for a normal poll", async () => {
  vi.useFakeTimers();
  let attempts = 0;
  const published = publication(first, "Recovered words");
  const request = vi.fn<ResearchRequest>(async (path) => {
    if (path === keywordsPath) return Response.json(catalog());
    if (path === transcriptPath(first))
      return ++attempts === 1
        ? apiError(500, "Temporary failure")
        : Response.json(receipt(published));
    throw new Error("Unexpected request");
  });
  try {
    const hook = await video(request);
    expect(hook.current.load.state).toBe("error");
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    expectReady(hook.current.load, published, ["Recovered", "words"]);
    await act(async () => vi.advanceTimersByTimeAsync(8000));
    expect(attempts).toBe(2);
  } finally {
    await cleanup?.();
    vi.useRealTimers();
  }
});

it("bounds a stalled publication body and ignores it when it finally arrives", async () => {
  vi.useFakeTimers();
  const clock = fakeOpeningClock();
  const stalled = deferred<unknown>();
  const response = Response.json({});
  vi.spyOn(response, "json").mockReturnValue(stalled.promise);
  const published = publication(first, "Recovered words");
  let attempts = 0;
  const request = vi.fn<ResearchRequest>(async (path) => {
    if (path === keywordsPath) return Response.json(catalog());
    return ++attempts === 1 ? response : Response.json(receipt(published));
  });
  try {
    const hook = await video(request);
    await act(async () => vi.advanceTimersByTimeAsync(3000));
    expect(attempts).toBe(2);
    expect(request.mock.calls[0]![1]?.signal?.aborted).toBe(true);
    expectReady(hook.current.load, published, ["Recovered", "words"]);
    await act(async () =>
      stalled.resolve(receipt(publication(first, "Stale words"))),
    );
    expectReady(hook.current.load, published, ["Recovered", "words"]);
  } finally {
    await cleanup?.();
    clock.mockRestore();
    vi.useRealTimers();
  }
});

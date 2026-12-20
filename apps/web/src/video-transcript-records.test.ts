import { act } from "react";
import * as transcriptVerification from "@research-video/transcript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ProjectKeywordCatalogSchema,
  PublishedEnglishTranscriptSchema,
} from "@research-video/contracts";

import {
  processingItem,
  processingWorklistItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { captionTimingFixture } from "../../../tests/fixtures/caption-timing-upgrade.ts";
import type { ResearchRequest } from "./research-library-data.ts";
import {
  deferred,
  renderRecordHook,
} from "./test-support/render-record-hook.ts";
import {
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
  "?captionTiming=1";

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
        phrase: `Alias ${n}`,
        normalizedPhrase: `alias ${n}`,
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
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await video(request);
    try {
      expect(hook.current.load).toEqual({ state: "loading" });
      expect(hook.current.keywords).toEqual(["Zebra", "Apple"]);
      expect(request).toHaveBeenCalledTimes(2);
      expect(request).toHaveBeenCalledWith(
        base + "/transcripts/clip-evidence/fixture%2Fa%3Fb?captionTiming=1",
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
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        () => useVideoTranscript(request, project, "M7lc1UVf-VE", 0, id(3)),
        undefined,
      );
      cleanup = hook.unmount;
      expect(hook.current.load.state).toBe("pending");
      ready = true;
      await act(async () => vi.advanceTimersByTimeAsync(1_000));
      expectReady(hook.current.load, published, ["Finished", "captions"]);
      const reads = request.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(reads);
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
    "transport",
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
            if (finished && terminal === "transport")
              return apiError(503, "Read failed");
            return apiError(404, "Not published");
          }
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
            : terminal === "refused" || terminal === "transport"
              ? "error"
              : "terminal",
        );
        const reads = request.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(request).toHaveBeenCalledTimes(reads);
      } finally {
        await cleanup?.();
        vi.useRealTimers();
      }
    },
  );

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
        const reads = request.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(10_000));
        expect(request).toHaveBeenCalledTimes(reads);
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
      const reads = request.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(reads);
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
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        () => useVideoTranscript(request, project, first, 0, id(3)),
        undefined,
      );
      cleanup = hook.unmount;
      expectReady(hook.current.load, published, ["Already", "ready"]);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(request).toHaveBeenCalledTimes(2);
    } finally {
      await cleanup?.();
      vi.useRealTimers();
    }
  });

  function phasedReceipt(
    transcript: Awaited<ReturnType<typeof captionTimingFixture>>["base"],
    state: "pending" | "unavailable" | "complete",
  ) {
    return {
      transcriptVersionId: state === "complete" ? id(102) : id(101),
      preferredLanguage: "en",
      english: transcript,
      original: transcript,
      timingUpgrade: {
        jobId: id(100),
        baseTranscriptVersionId: id(101),
        state,
      },
    };
  }

  it("moves pending to caption ready to a verified successor without re-reading caption bytes", async () => {
    const media = "M7lc1UVf-VE";
    const { base: captions, successor } = await captionTimingFixture(media);
    vi.useFakeTimers();
    try {
      let stage: "pending" | "base" | "successor" = "pending";
      let fullReads = 0;
      let statusReads = 0;
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path.startsWith(base + "/worklist?"))
          return Response.json({
            items: [
              processingWorklistItem(project, processingItem(id(3), id(4))),
            ],
            total: 1,
          });
        if (path === transcriptPath(media)) {
          fullReads++;
          return stage === "pending"
            ? apiError(404, "Not published")
            : Response.json(
                stage === "base"
                  ? phasedReceipt(captions, "pending")
                  : phasedReceipt(successor, "complete"),
              );
        }
        if (path.endsWith("?captionTiming=status")) {
          statusReads++;
          const { transcriptVersionId, timingUpgrade } =
            stage === "successor"
              ? phasedReceipt(successor, "complete")
              : phasedReceipt(captions, "pending");
          return Response.json({ transcriptVersionId, timingUpgrade });
        }
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        () => useVideoTranscript(request, project, media, 0, id(3)),
        undefined,
      );
      cleanup = hook.unmount;
      expect(hook.current.load.state).toBe("pending");
      stage = "base";
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      expect(hook.current.load).toMatchObject({
        state: "ready",
        transcript: captions,
        text: { wordTimed: false },
      });
      const baseReads = fullReads;
      await act(async () => vi.advanceTimersByTimeAsync(2000));
      expect(fullReads).toBe(baseReads);
      expect(statusReads).toBe(2);
      stage = "successor";
      // Await the real asynchronous WebCrypto verification, not just the fake timer.
      const verify = vi.spyOn(
        transcriptVerification,
        "isExactCaptionTimingUpgrade",
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1000);
        expect(verify).toHaveBeenCalledTimes(1);
        await expect(verify.mock.results[0]!.value).resolves.toBe(true);
      });
      expect(hook.current.load).toMatchObject({
        state: "ready",
        transcript: successor,
        compatibleBaseId: id(101),
        text: { wordTimed: true },
      });
      expect(fullReads).toBe(baseReads + 1);
      const calls = request.mock.calls.length;
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(request).toHaveBeenCalledTimes(calls);
    } finally {
      await cleanup?.();
      vi.useRealTimers();
    }
  });

  it.each([
    "unavailable",
    "transport",
    "refusal",
    "mismatch",
    "invalid-successor",
  ] as const)(
    "retains or clears caption evidence safely for %s",
    async (outcome) => {
      const { base: captions, successor } = await captionTimingFixture(first);
      vi.useFakeTimers();
      try {
        let reads = 0;
        const request = vi.fn<ResearchRequest>(async (path) => {
          if (path === keywordsPath) return Response.json(catalog());
          if (path === transcriptPath(first)) {
            reads++;
            if (reads > 1) {
              const invalid = {
                ...successor,
                segments: successor.segments.map((segment, index) =>
                  index === 0
                    ? { ...segment, text: "Different evidence" }
                    : segment,
                ),
              };
              return Response.json(phasedReceipt(invalid, "complete"));
            }
            return Response.json(phasedReceipt(captions, "pending"));
          }
          if (path.endsWith("?captionTiming=status")) {
            if (outcome === "refusal") return apiError(403, "Access refused");
            if (outcome === "transport") return apiError(503, "Try later");
            if (outcome === "invalid-successor") {
              const { transcriptVersionId, timingUpgrade } = phasedReceipt(
                successor,
                "complete",
              );
              return Response.json({ transcriptVersionId, timingUpgrade });
            }
            const { transcriptVersionId, timingUpgrade } = phasedReceipt(
              captions,
              "unavailable",
            );
            return Response.json({
              transcriptVersionId,
              timingUpgrade:
                outcome === "mismatch"
                  ? { ...timingUpgrade, jobId: id(999) }
                  : timingUpgrade,
            });
          }
          throw new Error(`Unexpected request: ${path}`);
        });
        const hook = await renderRecordHook(
          () => useVideoTranscript(request, project, first, 0, id(3)),
          undefined,
        );
        cleanup = hook.unmount;
        const verify = vi.spyOn(
          transcriptVerification,
          "isExactCaptionTimingUpgrade",
        );
        await act(async () => {
          await vi.advanceTimersByTimeAsync(
            outcome === "transport" ? 3000 : 1000,
          );
          if (outcome === "invalid-successor") {
            expect(verify).toHaveBeenCalledTimes(1);
            await expect(verify.mock.results[0]!.value).resolves.toBe(false);
          }
        });
        if (outcome === "refusal" || outcome === "mismatch") {
          expect(hook.current.load.state).toBe("error");
          expect(hook.current.load).not.toHaveProperty("transcript");
        } else {
          expect(hook.current.load).toMatchObject({
            state: "ready",
            transcript: captions,
            published: {
              timingUpgrade: {
                state: outcome === "unavailable" ? "unavailable" : "pending",
              },
            },
            ...(outcome === "unavailable" ? {} : { timingStopped: true }),
          });
        }
        const calls = request.mock.calls.length;
        await act(async () => vi.advanceTimersByTimeAsync(5000));
        expect(request).toHaveBeenCalledTimes(calls);
      } finally {
        await cleanup?.();
        vi.useRealTimers();
      }
    },
  );

  it("discards an in-flight upgrade after switching source scope", async () => {
    const { base: captions, successor } = await captionTimingFixture(first);
    const late = deferred<Response>();
    const replacement = publication(second, "New source");
    vi.useFakeTimers();
    try {
      const request = vi.fn<ResearchRequest>(async (path) => {
        if (path === keywordsPath) return Response.json(catalog());
        if (path === transcriptPath(first))
          return Response.json(phasedReceipt(captions, "pending"));
        if (path === transcriptPath(second))
          return Response.json(receipt(replacement));
        if (path.endsWith("?captionTiming=status")) return late.promise;
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await renderRecordHook(
        (media: string) =>
          useVideoTranscript(request, project, media, 0, id(3)),
        first as string,
      );
      cleanup = hook.unmount;
      await act(async () => vi.advanceTimersByTimeAsync(1000));
      const oldSignal = request.mock.calls.find(([path]) =>
        path.endsWith("?captionTiming=status"),
      )?.[1]?.signal;
      await hook.rerender(second);
      expect(oldSignal?.aborted).toBe(true);
      const { transcriptVersionId, timingUpgrade } = phasedReceipt(
        successor,
        "complete",
      );
      await act(async () =>
        late.resolve(Response.json({ transcriptVersionId, timingUpgrade })),
      );
      expectReady(hook.current.load, replacement, ["New", "source"]);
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
    expect(hook.current).toEqual({ load: { state: "loading" }, keywords: [] });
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
      expected: { state: "error", message: "Fixture read failed" },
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
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await video(request);
      expect(hook.current.load).toEqual(expected);
      expect(hook.current.keywords).toEqual(["Zebra", "Apple"]);
      expect(request).toHaveBeenCalledTimes(2);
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
        throw new Error(`Unexpected request: ${path}`);
      });
      const hook = await video(request);
      expectReady(hook.current.load, published, ["Synthetic", "words"]);
      expect(hook.current.keywords).toEqual([]);
      expect(request).toHaveBeenCalledTimes(2);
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
        expect(hook.current.keywords).toEqual(["Zebra", "Apple"]);
        expect(
          request.mock.calls.filter(([path]) => path === keywordsPath),
        ).toHaveLength(1);
        expect(request).toHaveBeenCalledTimes(3);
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
        `/api/projects/${otherProject}/transcripts/clip-evidence/${encodeURIComponent(first)}?captionTiming=1`
      )
        return Response.json(receipt(next));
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
      throw new Error(`Unexpected request: ${path}`);
    });
    const hook = await video(request);
    expectReady(hook.current.load, initial, ["Initial", "words"]);
    expect(hook.current.keywords).toEqual(["Zebra", "Apple"]);
    generation++;
    await hook.rerender({ mediaId: first, refresh: 1 });
    expectReady(hook.current.load, refreshed, ["Refreshed", "words"]);
    expect(hook.current.keywords).toEqual(["Updated"]);
    expect(request.mock.calls.map(([path]) => path).sort()).toEqual(
      [
        keywordsPath,
        transcriptPath(first),
        keywordsPath,
        transcriptPath(first),
      ].sort(),
    );
  });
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
    expect(hook.current).toEqual(["Zebra", "Apple"]);
    request.mockResolvedValueOnce(
      Response.json(catalog([keyword(55, "New", true)])),
    );
    await hook.rerender({ enabled: true, refresh: 1 });
    expect(hook.current).toEqual(["New"]);
    expect(request).toHaveBeenCalledTimes(2);
    for (const call of request.mock.calls)
      expect(call).toEqual([
        keywordsPath,
        { signal: expect.any(AbortSignal) },
        undefined,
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

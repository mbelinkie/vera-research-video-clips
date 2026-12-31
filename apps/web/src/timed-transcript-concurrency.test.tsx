import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { parseHTML } from "linkedom";
import { afterEach, expect, it, vi } from "vitest";
import {
  processingBatch,
  processingFixture,
  processingItem,
} from "../../../tests/fixtures/batches/source-processing.ts";
import { BatchWorkspace } from "./desktop-batch-workspace.tsx";

const { projectId, userId, videoId, siblingId, itemId, siblingItemId } =
  processingFixture;
const id = (n: number) =>
  `019fbb95-cd76-7920-93fa-${String(n).padStart(12, "0")}`;
const at = "2026-12-10T12:00:00.000Z";
const items = [
  processingItem(videoId, itemId),
  processingItem(siblingId, siblingItemId),
].map((item, index) => ({
  ...item,
  title: `Video ${index + 1}`,
  languageGate: {
    state: "needs_transcript" as const,
    status: "confirmed" as const,
    remediationReason: "select_supported_provider" as const,
    decision: {
      id: id(20 + index),
      projectId,
      videoId: item.catalogVideoId!,
      decisionVersion: 1,
      status: "confirmed" as const,
      basis: "user_confirmation" as const,
      resolvedLanguage: "dz",
      actorId: userId,
      createdAt: at,
    },
  },
}));
const batch = processingBatch(projectId, items);
const alternate = processingBatch(projectId, [
  processingItem(id(100), id(101), "transcribing", 3, id(102)),
]);
const alternateBatch = {
  ...alternate,
  batch: { ...alternate.batch, name: "Other batch" },
};

function deferredUpload() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

afterEach(() => vi.unstubAllGlobals());

it.each([
  {
    scenario: "finalize-expired",
    name: "settles and refreshes a row after finalize returns expired",
  },
  {
    scenario: "poll-expired",
    name: "settles and refreshes a row after takeover poll returns expired",
  },
  {
    scenario: "success",
    name: "finishes both overlapping imports across a sibling refresh",
  },
  {
    scenario: "failure",
    name: "keeps a failed import retryable while its sibling finishes",
  },
  {
    scenario: "stale-read",
    name: "ignores a status error from before the row import started",
  },
  {
    scenario: "navigation-return",
    name: "rejects retired uploads even after restarting the same row",
  },
  {
    scenario: "navigation",
    name: "rejects retired upload results while switching batches",
  },
])("$name", async ({ scenario }) => {
  const { window, document } = parseHTML(
    "<html><body><div id='root'></div></body></html>",
  );
  const uploads = [deferredUpload(), deferredUpload()];
  const alternateDetail = deferredUpload();
  const staleRead = deferredUpload();
  const started: string[] = [];
  const finalized: string[] = [];
  const takeoverTimers: (() => Promise<void>)[] = [];
  let expiryReturned = false;
  const expiryScenario =
    scenario === "finalize-expired" || scenario === "poll-expired";
  const grant = (index: number) => ({
    importId: id(30 + index),
    projectId,
    catalogVideoId: items[index]!.catalogVideoId!,
    batchItemId: items[index]!.id,
    sourceLanguage: "dz",
    languageDecisionId: items[index]!.languageGate.decision.id,
    languageDecisionVersion: 1,
    expiresAt: at,
    targets: ["original", "english"].map((role) => ({
      role,
      format: "srt",
      objectKey: `private/${index}/${role}`,
      uploadUrl: `https://upload.invalid/${index}/${role}`,
    })),
  });
  const status = (
    index: number,
    state: "staged" | "finalizing" | "finalized" | "expired" = "finalized",
  ) => ({
    importId: grant(index).importId,
    projectId,
    catalogVideoId: items[index]!.catalogVideoId!,
    batchItemId: items[index]!.id,
    sourceLanguage: "dz",
    targetLanguage: "en",
    languageDecisionId: grant(index).languageDecisionId,
    languageDecisionVersion: 1,
    createdAt: at,
    expiresAt: at,
    state,
    version: state === "finalized" ? 2 : 1,
    ...(state === "finalized"
      ? {
          candidate: {
            candidateId: id(40 + index),
            transcriptVersionId: id(50 + index),
            timingPrecision: "cue",
            finalizedAt: at,
          },
        }
      : {}),
  });
  const review = (index: number) => {
    const originalTrackId = id(60 + index);
    const cue = {
      id: id(80 + index),
      ordinal: 0,
      startMs: 0,
      endMs: 1000,
      text: "Original cue",
    };
    const track = {
      trackVersion: 1,
      source: "manual-import",
      provider: "researcher-timed-import",
      timingPrecision: "cue",
      totalCues: 1,
    };
    return {
      candidateId: id(40 + index),
      importId: grant(index).importId,
      transcriptVersionId: id(50 + index),
      projectId,
      catalogVideoId: items[index]!.catalogVideoId!,
      projectVideoVersion: 1,
      languageDecisionId: grant(index).languageDecisionId,
      languageDecisionVersion: 1,
      finalizedAt: at,
      offset: 0,
      limit: 25,
      hasMore: false,
      original: {
        ...track,
        trackId: originalTrackId,
        kind: "original",
        language: "dz",
        contentSha256: "a".repeat(64),
        cues: [cue],
      },
      english: {
        ...track,
        trackId: id(70 + index),
        kind: "english",
        language: "en",
        sourceTrackId: originalTrackId,
        contentSha256: "b".repeat(64),
        cues: [{ ...cue, id: id(90 + index), text: "English cue" }],
      },
    };
  };
  const reply = (body: unknown, code = 200) => ({
    status: code,
    body: JSON.stringify(body),
  });
  const request = vi.fn(
    async ({ path, method }: { path: string; method: string }) => {
      if (path.endsWith("/transcription-batches"))
        return reply({
          batches: [
            { batch: batch.batch, progress: batch.progress },
            { batch: alternateBatch.batch, progress: alternateBatch.progress },
          ],
        });
      if (path.endsWith(`/transcription-batches/${batch.batch.id}`))
        return reply(batch);
      if (path.endsWith(`/transcription-batches/${alternateBatch.batch.id}`)) {
        await alternateDetail.promise;
        return reply(alternateBatch);
      }
      if (path.includes("/worklist?")) return reply({ items: [], total: 0 });
      if (path.endsWith("/local-processing"))
        return reply({
          projectId,
          policy: { state: "automatic", version: 1 },
          workload: {
            queuedJobs: 0,
            activeJobs: 0,
            queuedKnownDurationMs: 0,
            activeKnownDurationMs: 0,
            queuedUnknownDurationCount: 0,
            activeUnknownDurationCount: 0,
            unprocessedActiveVideoCount: 0,
          },
        });
      if (path.endsWith("/keywords"))
        return reply({
          projectId,
          keywordSetVersion: 1,
          counts: {
            updating: false,
            pendingSourceCount: 0,
            failedSourceCount: 0,
            notCurrentSourceCount: 0,
            countedSourceCount: 0,
          },
          phraseConflicts: [],
          keywords: [],
          suggestions: [],
        });
      if (path.includes("/activity?"))
        return reply({ items: [], unreadCount: 0 });
      if (path.endsWith("/activity/clip-comments"))
        return reply({ notices: [], unreadCount: 0, fetchedAt: at });
      const index = items.findIndex((item) =>
        path.includes(`/videos/${item.catalogVideoId}/`),
      );
      if (
        index >= 0 &&
        method === "POST" &&
        path.endsWith("/timed-transcript-imports")
      )
        return reply(grant(index));
      if (index >= 0 && method === "POST" && path.endsWith("/finalize")) {
        if (index === 0 && expiryScenario) {
          expiryReturned = scenario === "finalize-expired";
          return reply(
            status(index, expiryReturned ? "expired" : "finalizing"),
          );
        }
        finalized.push(items[index]!.id);
        return reply(status(index));
      }
      if (index >= 0 && path.includes("/timed-transcript-imports?")) {
        if (
          index === 0 &&
          expiryScenario &&
          started.includes(grant(index).importId)
        ) {
          expiryReturned = true;
          return reply(status(index, "expired"));
        }
        // A background status read can fail after the row starts importing.
        if (scenario === "stale-read" && index === 0 && !started.length) {
          await staleRead.promise;
          return reply(
            {
              error: {
                code: "internal_error",
                message: "Stale status read",
                retryable: true,
              },
            },
            500,
          );
        }
        // A sibling's completed import refresh must not read a busy row.
        if (
          scenario === "success" &&
          index === 1 &&
          started.includes(grant(index).importId) &&
          !finalized.includes(siblingItemId)
        ) {
          return reply(
            {
              error: {
                code: "internal_error",
                message: "Busy status read",
                retryable: true,
              },
            },
            500,
          );
        }
      }
      if (
        index >= 0 &&
        path.includes("/timed-transcript-imports?") &&
        started.includes(grant(index).importId)
      ) {
        return reply(
          status(
            index,
            finalized.includes(items[index]!.id) ? "finalized" : "staged",
          ),
        );
      }
      if (
        index >= 0 &&
        path.includes("/timed-transcript-candidates/") &&
        finalized.includes(items[index]!.id)
      ) {
        return reply(review(index));
      }
      return reply(
        {
          error: { code: "not_found", message: "Not found", retryable: false },
        },
        404,
      );
    },
  );
  const view = Object.create(
    window,
    Object.getOwnPropertyDescriptors({
      setInterval: () => 0,
      clearInterval: () => {},
      requestAnimationFrame: () => 0,
      setTimeout: (callback: () => Promise<void>, delay: number) => {
        if (delay === 250) takeoverTimers.push(callback);
        return 0;
      },
      clearTimeout: () => {},
      researchVideoDesktop: {
        request,
        uploadTimedTranscript: async ({
          importId,
          role,
        }: {
          importId: string;
          role: string;
        }) => {
          started.push(importId);
          await uploads[importId === grant(0).importId ? 0 : 1]!.promise;
          return { objectVersionId: `${importId}-${role}` };
        },
      },
    }),
  );
  vi.stubGlobal("window", view);
  vi.stubGlobal("document", document);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(
    document.getElementById("root")! as unknown as HTMLElement,
  );
  const fields = () =>
    [...document.querySelectorAll("fieldset")].filter(
      (field) =>
        field.querySelector("legend")?.textContent ===
        "Import timed original and English transcripts",
    );
  const button = (index: number) => fields()[index]!.querySelector("button")!;
  const inputs = (index: number) => [
    ...fields()[index]!.querySelectorAll("input"),
  ];
  try {
    await act(async () => {
      root.render(
        <BatchWorkspace
          {...({
            authorization: "fixture",
            projectId,
            projects: [
              { id: projectId, name: "Fixture", currentUserRole: "owner" },
            ],
            batchScope: {},
            bulkAddRequest: 0,
            destination: "videos",
            currentUserId: userId,
            desktopAuthStatus: { state: "signed_in" },
            transcriptionExecutionPolicy: {
              schemaVersion: 1,
              execution: "local",
              fallback: "local",
            },
            onAuthorizationChange: () => {},
            onProjectChange: () => {},
            onProjectsChange: () => {},
            onOpenSourceClip: () => {},
            onOpenReadyVideo: () => {},
            onUnreadActivityChange: () => {},
          } as unknown as ComponentProps<typeof BatchWorkspace>)}
        />,
      );
    });
    expect(fields()).toHaveLength(2);
    const startRow = async (index: number, expectedUploads = 2) => {
      await act(async () => {
        for (const input of inputs(index)) {
          Object.defineProperty(input, "files", {
            configurable: true,
            value: [
              new File(
                ["1\n00:00:00,000 --> 00:00:01,000\nFixture\n"],
                "fixture.srt",
              ),
            ],
          });
          input.dispatchEvent(new window.Event("change", { bubbles: true }));
        }
      });
      expect(button(index).hasAttribute("disabled")).toBe(false);
      await act(async () => {
        button(index).dispatchEvent(
          new window.Event("click", { bubbles: true }),
        );
        await vi.waitFor(() =>
          expect(
            started.filter((value) => value === grant(index).importId),
          ).toHaveLength(expectedUploads),
        );
      });
      expect(button(index).textContent).toBe("Importing timed transcripts");
    };
    for (const index of [0, 1]) await startRow(index);
    if (expiryScenario) {
      const statusReads = () =>
        request.mock.calls.filter(([{ path }]) =>
          path.includes(`/videos/${videoId}/timed-transcript-imports?`),
        ).length;
      const beforeExpiry = statusReads();
      await act(async () => uploads[0]!.resolve());
      if (scenario === "poll-expired") {
        expect(takeoverTimers).toHaveLength(1);
        expect(button(0).textContent).toBe("Importing timed transcripts");
        await act(async () => takeoverTimers.shift()!());
      }
      expect(expiryReturned).toBe(true);
      expect(fields()[0]!.textContent).toContain(
        "Timed transcript import grant has expired.",
      );
      expect(button(0).hasAttribute("disabled")).toBe(false);
      expect(button(1).textContent).toBe("Importing timed transcripts");
      // One GET is the takeover poll itself, not the post-settlement refresh.
      expect(statusReads() - beforeExpiry).toBeGreaterThan(
        scenario === "poll-expired" ? 1 : 0,
      );
      const afterExpiry = statusReads();
      await act(async () => uploads[1]!.resolve());
      expect(statusReads()).toBeGreaterThan(afterExpiry);
      expect(button(0).hasAttribute("disabled")).toBe(false);
      expect(finalized).toEqual([siblingItemId]);
      return;
    }
    if (scenario === "stale-read") {
      await act(async () => staleRead.resolve());
      expect(button(0).textContent).toBe("Importing timed transcripts");
      expect(fields()[0]!.textContent).not.toContain("Stale status read");
      await act(async () => uploads[0]!.resolve());
      await act(async () => uploads[1]!.resolve());
      expect(finalized).toEqual([itemId, siblingItemId]);
      return;
    }
    if (scenario === "navigation" || scenario === "navigation-return") {
      const select = async (name: string) => {
        const selection = [
          ...document.querySelectorAll("button.batch-list-item"),
        ].find((entry) => entry.textContent?.includes(name))!;
        expect(selection).toBeDefined();
        await act(async () =>
          selection.dispatchEvent(new window.Event("click", { bubbles: true })),
        );
      };
      await select("Other batch");
      expect(
        request.mock.calls.some(([{ path }]) =>
          path.endsWith(`/transcription-batches/${alternateBatch.batch.id}`),
        ),
      ).toBe(true);
      if (scenario === "navigation-return") {
        await act(async () => alternateDetail.resolve());
        expect(fields()).toHaveLength(0);
        await select(batch.batch.name);
        expect(fields()).toHaveLength(2);
        // The new operation reuses the same row key and generation number.
        await startRow(0, 4);
        await act(async () => {
          uploads[0]!.resolve();
          uploads[1]!.resolve();
        });
        expect(finalized).toEqual([itemId]);
        expect(fields()[0]!.textContent).toContain(
          "Timed bilingual candidate finalized for review.",
        );
        return;
      }
      // The other detail has not arrived; neither retired upload may finalize.
      await act(async () => {
        uploads[0]!.resolve();
        uploads[1]!.resolve();
      });
      expect(finalized).toEqual([]);
      await act(async () => {
        alternateDetail.resolve();
      });
      expect(fields()).toHaveLength(0);
      await select(batch.batch.name);
      expect(fields()).toHaveLength(2);
      for (const index of [0, 1]) {
        expect(
          inputs(index).every((input) => !input.hasAttribute("disabled")),
        ).toBe(true);
        expect(button(index).textContent).toBe("Import timed transcripts");
      }
      return;
    }
    if (scenario === "failure") {
      await act(async () =>
        uploads[0]!.reject(new Error("Upload interrupted")),
      );
      expect(button(0).textContent).toBe("Import timed transcripts");
      expect(button(0).hasAttribute("disabled")).toBe(false);
      expect(fields()[0]!.textContent).toContain("Upload interrupted");
      expect(button(1).textContent).toBe("Importing timed transcripts");
      await act(async () => uploads[1]!.resolve());
      expect(finalized).toEqual([siblingItemId]);
      expect(button(0).hasAttribute("disabled")).toBe(false);
      expect(fields()[0]!.textContent).toContain("Upload interrupted");
      expect(fields()[1]!.textContent).toContain(
        "Timed bilingual candidate finalized for review.",
      );
      return;
    }
    const batchReads = () =>
      request.mock.calls.filter(([{ path }]) =>
        path.endsWith(`/transcription-batches/${batch.batch.id}`),
      ).length;
    const beforeRefresh = batchReads();
    await act(async () => {
      uploads[0]!.resolve();
    });
    expect(finalized).toEqual([itemId]);
    expect(fields()[0]!.textContent).toContain(
      "Timed bilingual candidate finalized for review.",
    );
    expect(inputs(0).every((input) => !input.hasAttribute("disabled"))).toBe(
      true,
    );
    expect(batchReads()).toBeGreaterThan(beforeRefresh);
    expect(button(1).textContent).toBe("Importing timed transcripts");
    await act(async () => {
      uploads[1]!.resolve();
    });
    expect(finalized).toEqual([itemId, siblingItemId]);
    for (const index of [0, 1]) {
      expect(fields()[index]!.textContent).toContain(
        "Timed bilingual candidate finalized for review.",
      );
      expect(
        inputs(index).every((input) => !input.hasAttribute("disabled")),
      ).toBe(true);
      expect(button(index).textContent).toBe("Import timed transcripts");
    }
    const activateButtons = [...document.querySelectorAll("button")].filter(
      (entry) => entry.textContent === "Activate this exact version",
    );
    expect(activateButtons).toHaveLength(2);
    expect(
      activateButtons.every((entry) => !entry.hasAttribute("disabled")),
    ).toBe(true);
  } finally {
    await act(async () => root.unmount());
  }
});

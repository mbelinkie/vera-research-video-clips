import { afterEach, expect, it, vi } from "vitest";
import {
  CreateTranscriptionBatchResponseSchema,
  RetryTranscriptionBatchItemResponseSchema,
  ProjectVideoWorklistPageSchema,
  TranscriptionBatchListResponseSchema,
  type DesktopApiRequest,
} from "@research-video/contracts";
import {
  pollWorkspaceRetry,
  retryWorkspaceTranscript,
  type WorkspaceRetry,
} from "./desktop-transcript-retry.ts";
const projectId = "019fbb95-cd76-7920-93fa-e23ba755ee41";
const catalogVideoId = "019fbb95-cd76-7920-93fa-e23ba755ee42";
const batchId = "019fbb95-cd76-7920-93fa-e23ba755ee43";
const itemId = "019fbb95-cd76-7920-93fa-e23ba755ee44";
const createdBy = "019fbb95-cd76-7920-93fa-e23ba755ee45";
const now = "2026-11-19T12:00:00.000Z";
const pendingRetry: WorkspaceRetry = {
  projectId,
  catalogVideoId,
  batchId,
  itemId,
  generation: 1,
};
const detailPath = `/api/projects/${projectId}/transcription-batches/${batchId}`;
type Detail = ReturnType<typeof CreateTranscriptionBatchResponseSchema.parse>;
type ItemState = Detail["items"][number]["state"];
function detail(state: ItemState): Detail {
  return CreateTranscriptionBatchResponseSchema.parse({
    batch: {
      id: batchId,
      projectId,
      name: "Synthetic retry",
      targetLanguage: "en",
      transcriptionProfile: "default",
      sourcePolicy: "prefer-existing",
      executionLocation: "local",
      priority: "normal",
      transcriptionExecutionPolicy: {
        schemaVersion: 1,
        execution: "local",
        fallback: "local",
      },
      dispatchStatus: "active",
      createdBy,
      createdAt: now,
      updatedAt: now,
      version: 1,
    },
    items: [
      {
        id: itemId,
        batchId,
        catalogVideoId,
        inputIndex: 0,
        input: "https://www.youtube.com/watch?v=RetryItem01",
        status: "ready",
        processingNeed: "transcription",
        state,
        reviewStatus: "unreviewed",
        attempt: 1,
        version: 3,
        createdAt: now,
        updatedAt: now,
        ...(state === "failed"
          ? {
              error: {
                code: "fixture_failure",
                message: "Fixture job failed",
                retryable: true,
              },
            }
          : {}),
      },
    ],
    summary: {
      total: 1,
      ready: 1,
      existingTranscripts: 0,
      duplicates: 0,
      unsupported: 0,
      metadataFailed: 0,
    },
    progress: {
      total: 1,
      queued: Number(state === "queued"),
      active: Number(state === "transcribing"),
      readyForReview: Number(state === "ready_for_review"),
      blocked: Number(state === "blocked"),
      failed: Number(state === "failed"),
      retryableFailed: Number(state === "failed"),
      canceled: Number(state === "canceled"),
      unreviewed: 1,
      reviewing: 0,
      reviewed: 0,
      skipped: 0,
    },
  });
}
function reply(payload: unknown, status = 200) {
  return {
    status,
    body: JSON.stringify(payload),
    contentType: "application/json",
  };
}
function harness() {
  const request =
    vi.fn<(input: DesktopApiRequest) => Promise<ReturnType<typeof reply>>>();
  let tick: (() => void) | undefined;
  const setInterval = vi.fn((callback: () => void, ms: number) => {
    expect(ms).toBe(3000);
    tick = callback;
    return 17;
  });
  const clearInterval = vi.fn((id: number) => {
    expect(id).toBe(17);
  });
  const fetch = vi.fn(async () => {
    throw new Error("unexpected network");
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("window", {
    researchVideoDesktop: { request },
    setInterval,
    clearInterval,
  });
  const callbacks = {
    setWorkspaceMessage: vi.fn(),
    setWorkspaceReload: vi.fn(),
    setWorkspaceRetry: vi.fn(),
    setWorkspaceLoadState: vi.fn(),
  };
  return {
    request,
    setInterval,
    clearInterval,
    fetch,
    callbacks,
    tick: () => tick!,
  };
}
afterEach(() => vi.unstubAllGlobals());
const drain = () => new Promise<void>((resolve) => setImmediate(resolve));

type Harness = ReturnType<typeof harness>;
function startPoll(h: Harness, isCurrent = () => true) {
  return pollWorkspaceRetry({
    authorization: "desktop-connected",
    pendingRetry,
    isCurrent,
    ...h.callbacks,
  });
}

function expectNoWrites(h: Harness) {
  for (const callback of Object.values(h.callbacks)) {
    expect(callback).not.toHaveBeenCalled();
  }
}

async function expectStopped(h: Harness, count = 1) {
  expect(h.clearInterval).toHaveBeenCalledExactlyOnceWith(17);
  const captured = h.tick();
  captured();
  await drain();
  captured();
  await drain();
  expect(h.request).toHaveBeenCalledTimes(count);
  expect(h.fetch).not.toHaveBeenCalled();
}

it.each([
  ["ready_for_review", "Transcript published. Loading it now…", undefined],
  ["failed", "Fixture job failed", "failed"],
  ["canceled", "The transcript retry was canceled.", "unavailable"],
  [
    "blocked",
    "Transcript processing needs attention in Project Videos.",
    "unavailable",
  ],
  [
    "needs_language_confirmation",
    "Confirm the spoken language in Project Videos to continue.",
    "unavailable",
  ],
] as const)(
  "stops without React cleanup on %s",
  async (state, message, loadState) => {
    const h = harness();
    h.request.mockResolvedValue(reply(detail(state)));
    const stop = startPoll(h);
    try {
      await drain();
      expect(h.request).toHaveBeenCalledExactlyOnceWith({
        target: "cloud",
        method: "GET",
        path: detailPath,
      });
      expect(h.callbacks.setWorkspaceMessage).toHaveBeenCalledExactlyOnceWith(
        message,
      );
      expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledExactlyOnceWith(
        undefined,
      );
      if (loadState)
        expect(
          h.callbacks.setWorkspaceLoadState,
        ).toHaveBeenCalledExactlyOnceWith(loadState);
      else expect(h.callbacks.setWorkspaceLoadState).not.toHaveBeenCalled();
      expect(h.callbacks.setWorkspaceReload).toHaveBeenCalledTimes(
        state === "ready_for_review" ? 1 : 0,
      );
      if (state === "ready_for_review")
        expect(h.callbacks.setWorkspaceReload.mock.calls[0]![0](10)).toBe(11);
      await expectStopped(h);
      expect(h.callbacks.setWorkspaceMessage).toHaveBeenCalledTimes(1);
      expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledTimes(1);
      expect(h.callbacks.setWorkspaceReload).toHaveBeenCalledTimes(
        state === "ready_for_review" ? 1 : 0,
      );
      stop();
      expect(h.clearInterval).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  },
);

const otherId = "019fbb95-cd76-7920-93fa-e23ba755ee46";

function mismatchedDetail(
  kind: "project" | "batch" | "item" | "item batch" | "video" | "missing",
) {
  const d = detail("ready_for_review");
  switch (kind) {
    case "project":
      d.batch.projectId = otherId;
      break;
    case "batch":
      d.batch.id = otherId;
      break;
    case "item":
      d.items[0]!.id = otherId;
      break;
    case "item batch":
      d.items[0]!.batchId = otherId;
      break;
    case "video":
      d.items[0]!.catalogVideoId = otherId;
      break;
    case "missing":
      d.items = [];
      break;
  }
  return CreateTranscriptionBatchResponseSchema.parse(d);
}

it.each([
  [
    "malformed JSON",
    () => ({ status: 200, body: "{", contentType: "application/json" }),
    undefined,
  ],
  ["invalid payload", () => reply({ batch: {} }), undefined],
  [
    "wrong project",
    () => reply(mismatchedDetail("project")),
    "The retry batch does not belong to this workspace.",
  ],
  [
    "wrong batch",
    () => reply(mismatchedDetail("batch")),
    "The retry batch does not belong to this workspace.",
  ],
  [
    "wrong item",
    () => reply(mismatchedDetail("item")),
    "The retried transcription item is missing.",
  ],
  [
    "wrong item batch",
    () => reply(mismatchedDetail("item batch")),
    "The retried transcription item is missing.",
  ],
  [
    "wrong video",
    () => reply(mismatchedDetail("video")),
    "The retried transcription item is missing.",
  ],
  [
    "missing item",
    () => reply(mismatchedDetail("missing")),
    "The retried transcription item is missing.",
  ],
] as const)(
  "stops and surfaces refresh error on %s",
  async (_name, response, message) => {
    const h = harness();
    h.request.mockImplementation(async () => response());
    const stop = startPoll(h);
    try {
      await drain();
      expect(h.callbacks.setWorkspaceMessage).toHaveBeenCalledExactlyOnceWith(
        message ?? expect.any(String),
      );
      expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledExactlyOnceWith(
        undefined,
      );
      expect(h.callbacks.setWorkspaceLoadState).toHaveBeenCalledExactlyOnceWith(
        "failed",
      );
      expect(h.callbacks.setWorkspaceReload).not.toHaveBeenCalled();
      await expectStopped(h);
      expect(h.callbacks.setWorkspaceMessage).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  },
);

it.each([
  [
    "HTTP failure",
    () =>
      reply(
        {
          error: {
            code: "offline",
            message: "Fixture unavailable",
            retryable: true,
          },
        },
        503,
      ),
    "Unable to refresh transcript retry.",
  ],
  [
    "bridge rejection",
    () => {
      throw new Error("Bridge disconnected");
    },
    "Bridge disconnected",
  ],
] as const)(
  "keeps polling after a temporary %s",
  async (_name, response, message) => {
    const h = harness();
    h.request
      .mockImplementationOnce(async () => response())
      .mockResolvedValueOnce(reply(detail("ready_for_review")));
    const stop = startPoll(h);
    try {
      await drain();
      expect(h.callbacks.setWorkspaceMessage).toHaveBeenCalledExactlyOnceWith(
        message,
      );
      expect(h.callbacks.setWorkspaceRetry).not.toHaveBeenCalled();
      expect(h.callbacks.setWorkspaceLoadState).not.toHaveBeenCalled();
      h.tick()();
      await drain();
      expect(h.callbacks.setWorkspaceReload).toHaveBeenCalledTimes(1);
    } finally {
      stop();
    }
  },
);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

it("polls immediately, skips overlapping ticks, continues through canceling and stops on ready", async () => {
  const h = harness();
  const held = deferred<ReturnType<typeof reply>>();
  h.request
    .mockReturnValueOnce(held.promise)
    .mockResolvedValueOnce(reply(detail("canceling")))
    .mockResolvedValueOnce(reply(detail("ready_for_review")));
  const stop = startPoll(h);
  try {
    expect(h.request).toHaveBeenCalledTimes(1);
    h.tick()();
    h.tick()();
    expect(h.request).toHaveBeenCalledTimes(1);
    expectNoWrites(h);
    held.resolve(reply(detail("queued")));
    await drain();
    expect(h.callbacks.setWorkspaceLoadState).toHaveBeenCalledExactlyOnceWith(
      "unavailable",
    );
    expect(h.callbacks.setWorkspaceMessage).toHaveBeenCalledExactlyOnceWith(
      "Checking the YouTube transcript before Whisper…",
    );
    expect(h.clearInterval).not.toHaveBeenCalled();
    h.tick()();
    await drain();
    expect(h.request).toHaveBeenCalledTimes(2);
    expect(h.clearInterval).not.toHaveBeenCalled();
    expect(h.callbacks.setWorkspaceRetry).not.toHaveBeenCalled();
    expect(h.callbacks.setWorkspaceReload).not.toHaveBeenCalled();
    h.tick()();
    await drain();
    expect(h.callbacks.setWorkspaceReload).toHaveBeenCalledOnce();
    await expectStopped(h, 3);
    expect(h.callbacks.setWorkspaceReload).toHaveBeenCalledOnce();
  } finally {
    stop();
  }
});

it.each(["cleanup", "stale", "stale rejection"] as const)(
  "ignores in-flight completion after %s",
  async (kind) => {
    const h = harness();
    const held = deferred<ReturnType<typeof reply>>();
    h.request.mockReturnValueOnce(held.promise);
    let current = true;
    const stop = startPoll(h, () => current);
    try {
      if (kind === "cleanup") stop();
      else current = false;
      if (kind === "stale rejection") held.reject(new Error("Late error"));
      else held.resolve(reply(detail("ready_for_review")));
      await drain();
      expectNoWrites(h);
      await expectStopped(h);
      expectNoWrites(h);
    } finally {
      stop();
    }
  },
);

it("does not start a timer or request for an already stale retry", () => {
  const h = harness();
  const stop = startPoll(h, () => false);
  try {
    expect(h.request).not.toHaveBeenCalled();
    expect(h.setInterval).not.toHaveBeenCalled();
    expectNoWrites(h);
  } finally {
    stop();
  }
});

it("cleans up an idle interval when the retry becomes stale", async () => {
  const h = harness();
  h.request.mockResolvedValue(reply(detail("queued")));
  let current = true;
  const stop = startPoll(h, () => current);
  try {
    await drain();
    for (const callback of Object.values(h.callbacks)) callback.mockClear();
    current = false;
    h.tick()();
    await drain();
    await expectStopped(h);
    expectNoWrites(h);
  } finally {
    stop();
  }
});

const base = `/api/projects/${projectId}`;
const retryPath = detailPath + `/items/${itemId}/retry`;
function setupRetry(
  h: Harness,
  response: () => ReturnType<typeof reply> | Promise<ReturnType<typeof reply>>,
  failed = detail("failed"),
) {
  h.request.mockImplementation(async (input) => {
    if (
      input.method === "GET" &&
      input.path === base + "/worklist?limit=50&view=all"
    )
      return reply(
        ProjectVideoWorklistPageSchema.parse({ items: [], total: 0 }),
      );
    if (
      input.method === "GET" &&
      input.path === base + "/transcription-batches"
    )
      return reply(
        TranscriptionBatchListResponseSchema.parse({
          batches: [{ batch: failed.batch, progress: failed.progress }],
        }),
      );
    if (input.method === "GET" && input.path === detailPath)
      return reply(failed);
    if (input.path === retryPath && input.method === "POST") return response();
    throw new Error(
      "Unexpected fixture request: " + input.method + " " + input.path,
    );
  });
}
function startRetry(h: Harness, isCurrent = () => true) {
  return retryWorkspaceTranscript({
    authorization: "desktop-connected",
    projectId,
    target: { projectId, catalogVideoId },
    attempt: { projectId, catalogVideoId, generation: 1 },
    isCurrent,
    ...h.callbacks,
  });
}
function receipt(outcome: "queued" | "already_queued" = "queued") {
  return RetryTranscriptionBatchItemResponseSchema.parse({
    projectId,
    batchId,
    item: { ...detail("queued").items[0], version: 4 },
    outcome,
  });
}
function expectExactRetry(h: Harness) {
  expect(h.request.mock.calls.map(([req]) => req)).toEqual([
    {
      target: "cloud",
      method: "GET",
      path: base + "/worklist?limit=50&view=all",
    },
    { target: "cloud", method: "GET", path: base + "/transcription-batches" },
    { target: "cloud", method: "GET", path: detailPath },
    {
      target: "cloud",
      method: "POST",
      path: retryPath,
      contentType: "application/json",
      body: JSON.stringify({
        idempotencyKey: `workspace-transcript-retry:${projectId}:${itemId}:v3`,
        expectedVersion: 3,
      }),
    },
  ]);
  expect(h.setInterval).not.toHaveBeenCalled();
  expect(h.fetch).not.toHaveBeenCalled();
}

it.each(["queued", "already_queued"] as const)(
  "accepts exact %s POST receipt",
  async (outcome) => {
    const h = harness();
    setupRetry(h, () => reply(receipt(outcome)));
    await startRetry(h);
    expectExactRetry(h);
    expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledExactlyOnceWith(
      pendingRetry,
    );
    expect(h.callbacks.setWorkspaceLoadState.mock.calls).toEqual([
      ["loading"],
      ["unavailable"],
    ]);
    expect(h.callbacks.setWorkspaceMessage).toHaveBeenLastCalledWith(
      "Retry queued. Checking the YouTube transcript before Whisper…",
    );
    expect(h.callbacks.setWorkspaceReload).not.toHaveBeenCalled();
  },
);

it("surfaces a current retry POST error and does not schedule polling", async () => {
  const h = harness();
  setupRetry(h, () =>
    reply(
      {
        error: {
          code: "fixture_conflict",
          message: "Retry rejected",
          retryable: false,
        },
      },
      409,
    ),
  );
  await startRetry(h);
  expectExactRetry(h);
  expect(h.callbacks.setWorkspaceLoadState.mock.calls).toEqual([
    ["loading"],
    ["failed"],
  ]);
  expect(h.callbacks.setWorkspaceMessage).toHaveBeenLastCalledWith(
    "Retry rejected",
  );
  expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledExactlyOnceWith(
    undefined,
  );
  expect(h.callbacks.setWorkspaceReload).not.toHaveBeenCalled();
});

it.each(["project", "batch", "item", "item batch", "video"] as const)(
  "rejects schema-valid POST receipt with wrong %s",
  async (kind) => {
    const h = harness();
    const result = receipt();
    switch (kind) {
      case "project":
        result.projectId = otherId;
        break;
      case "batch":
        result.batchId = otherId;
        break;
      case "item":
        result.item.id = otherId;
        break;
      case "item batch":
        result.item.batchId = otherId;
        break;
      case "video":
        result.item.catalogVideoId = otherId;
        break;
    }
    setupRetry(h, () =>
      reply(RetryTranscriptionBatchItemResponseSchema.parse(result)),
    );
    await startRetry(h);
    expectExactRetry(h);
    expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledExactlyOnceWith(
      undefined,
    );
    expect(h.callbacks.setWorkspaceLoadState.mock.calls).toEqual([
      ["loading"],
      ["failed"],
    ]);
    expect(h.callbacks.setWorkspaceMessage).toHaveBeenLastCalledWith(
      "The retry receipt does not belong to this workspace item.",
    );
    expect(h.callbacks.setWorkspaceReload).not.toHaveBeenCalled();
  },
);

it("does not POST when failed detail has no exact video", async () => {
  const h = harness();
  const failed = detail("failed");
  failed.items[0]!.catalogVideoId = otherId;
  setupRetry(
    h,
    () => {
      throw new Error("Unexpected POST");
    },
    CreateTranscriptionBatchResponseSchema.parse(failed),
  );
  await startRetry(h);
  expect(h.request.mock.calls.map(([req]) => req.method)).toEqual([
    "GET",
    "GET",
    "GET",
  ]);
  expect(h.callbacks.setWorkspaceReload).toHaveBeenCalledOnce();
  expect(h.callbacks.setWorkspaceRetry).toHaveBeenCalledExactlyOnceWith(
    undefined,
  );
  expect(h.callbacks.setWorkspaceLoadState).toHaveBeenLastCalledWith("failed");
  expect(h.callbacks.setWorkspaceMessage).toHaveBeenLastCalledWith(
    expect.stringContaining("No retryable failed job exists"),
  );
  expect(h.setInterval).not.toHaveBeenCalled();
});

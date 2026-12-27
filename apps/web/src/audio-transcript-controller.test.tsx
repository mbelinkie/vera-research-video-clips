import { act } from "react";
import { describe, expect, it, vi } from "vitest";
import { AudioAssetManifestSchema } from "@research-video/contracts";
import {
  audioTranscriptEligible,
  startAudioTranscript,
  useAudioTranscriptController,
  type AudioTranscriptController,
} from "./audio-transcript-controller.ts";
import { deferredResponse, renderPanel } from "./test-support/render-panel.ts";
import type { ResearchRequest } from "./research-library-data.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const sha = "a".repeat(64);
const url = AudioAssetManifestSchema.parse({
  durationMs: 2000,
  playbackDurationMs: 2000,
  peaks: Array(256).fill(0),
  origin: { kind: "url" },
  playbackSha256: sha,
  mimeType: "audio/wav",
});
const file = AudioAssetManifestSchema.parse({
  ...url,
  origin: { kind: "file", originalSha256: sha },
});
const target = {
  sourceId,
  manifest: url,
  registered: false,
  originalAvailable: false,
};
const policy = (state: "automatic" | "paused") => ({
  projectId,
  policy: { state, version: 1 },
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
const pending = { state: "pending", attempt: 1, active: true };
const signal = () => new AbortController().signal;
describe("automatic Sound runner", () => {
  it("waits for verified local original; never sends original bytes to cloud", async () => {
    const request = vi.fn<ResearchRequest>(async (path) =>
      Response.json(
        path.endsWith("local-processing") ? policy("automatic") : pending,
      ),
    );
    const missing = { ...target, manifest: file, registered: true };
    expect(audioTranscriptEligible(missing, true)).toBe(false);
    await startAudioTranscript(
      request,
      projectId,
      missing,
      true,
      false,
      signal(),
    );
    expect(request).not.toHaveBeenCalled();
    await startAudioTranscript(
      request,
      projectId,
      { ...missing, originalAvailable: true },
      true,
      true,
      signal(),
    );
    expect(request.mock.calls[1]).toEqual([
      expect.stringContaining(
        "/local-files/" + sourceId + "/transcript?retry=true",
      ),
      expect.objectContaining({ method: "POST", body: "{}" }),
      "local",
    ]);
    request.mockClear();
    const original = new File(["original"], "recording.wav");
    await startAudioTranscript(
      request,
      projectId,
      { ...missing, registered: false, file: original },
      true,
      false,
      signal(),
    );
    expect(request.mock.calls[1]).toEqual([
      expect.stringContaining("/audio/" + sourceId + "/transcript"),
      expect.objectContaining({ body: original }),
      "local",
    ]);
  });
  it("paused policy makes no write, host auto and explicit retry use correct request", async () => {
    const request = vi.fn<ResearchRequest>(async (path) =>
      Response.json(
        path.endsWith("local-processing") ? policy("paused") : pending,
      ),
    );
    await startAudioTranscript(
      request,
      projectId,
      target,
      false,
      false,
      signal(),
    );
    expect(request).toHaveBeenCalledTimes(1);
    request.mockImplementation(async (path) =>
      Response.json(
        path.endsWith("local-processing") ? policy("automatic") : pending,
      ),
    );
    await startAudioTranscript(
      request,
      projectId,
      target,
      false,
      false,
      signal(),
    );
    await startAudioTranscript(
      request,
      projectId,
      target,
      false,
      true,
      signal(),
    );
    const posts = request.mock.calls.filter(
      ([, init]) => init?.method === "POST",
    );
    expect(posts.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
      { mode: "url", retry: false },
      { mode: "url", retry: true },
    ]);
  });
  it("prefers local URL recognition and falls back only on unavailable local provider", async () => {
    const request = vi.fn<ResearchRequest>(async (path, _init, target) =>
      path.endsWith("local-processing")
        ? Response.json(policy("automatic"))
        : path.endsWith("playback")
          ? new Response(new Blob(["kept"]))
          : target === "local"
            ? Response.json({}, { status: 503 })
            : Response.json(pending),
    );
    await startAudioTranscript(
      request,
      projectId,
      target,
      true,
      false,
      signal(),
    );
    const posts = request.mock.calls.filter(
      ([, init]) => init?.method === "POST",
    );
    expect(posts[0]?.[2]).toBe("local");
    expect(posts[1]?.[2]).toBeUndefined();
    expect(JSON.parse(String(posts[1]?.[1]?.body))).toEqual({
      mode: "url",
      retry: false,
    });
  });
  it("cancellation during policy read prevents recognition even when transport ignores abort", async () => {
    const abort = new AbortController();
    const request = vi.fn<ResearchRequest>(async () => {
      abort.abort();
      return Response.json(policy("automatic"));
    });
    await expect(
      startAudioTranscript(
        request,
        projectId,
        target,
        false,
        false,
        abort.signal,
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(1);
  });
});

describe("several sounds in one project", () => {
  async function mount(request: ResearchRequest) {
    let controller!: AudioTranscriptController;
    function Runner() {
      controller = useAudioTranscriptController(
        request,
        projectId,
        "user",
        true,
        false,
      );
      return null;
    }
    const panel = await renderPanel(<Runner />);
    return { panel, controller: () => controller };
  }
  const sound = (name: string) => ({ ...target, sourceId: name });
  const posted = (request: ReturnType<typeof vi.fn<ResearchRequest>>) =>
    request.mock.calls
      .filter(([, init]) => init?.method === "POST")
      .map(([path]) => path.split("/").at(-2));
  it("starts every sound added in a row, one after another", async () => {
    const first = deferredResponse();
    const request = vi.fn<ResearchRequest>(async (path) =>
      path.endsWith("local-processing")
        ? Response.json(policy("automatic"))
        : path.includes("/A/")
          ? first.promise
          : Response.json(pending),
    );
    const { panel, controller } = await mount(request);
    try {
      await act(async () => {
        for (const name of ["A", "B", "C", "A", "B"])
          controller().start(sound(name));
      });
      expect(posted(request)).toEqual(["A"]);
      expect(controller().working("C")).toBe(true);
      await act(async () => first.resolve(Response.json(pending)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(posted(request)).toEqual(["A", "B", "C"]);
      });
      expect(controller().working("C")).toBe(false);
    } finally {
      await panel.unmount();
    }
  });
  it("waits for a busy recognizer and says when none is here", async () => {
    vi.useFakeTimers();
    let busy = 5;
    const request = vi.fn<ResearchRequest>(async (path) =>
      path.endsWith("local-processing")
        ? Response.json(policy("automatic"))
        : path.includes("/B/")
          ? Response.json(
              {
                error: {
                  code: "no_recognizer",
                  message: "None here.",
                  retryable: true,
                },
              },
              { status: 503 },
            )
          : busy-- > 0
            ? Response.json({}, { status: 429 })
            : Response.json(pending),
    );
    const { panel, controller } = await mount(request);
    try {
      await act(async () => controller().start(sound("A")));
      for (let turn = 0; turn < 5; turn++) {
        expect(controller().errorFor("A")).toBeUndefined();
        await act(async () => vi.advanceTimersByTimeAsync(30_000));
      }
      expect(posted(request)).toHaveLength(6);
      expect(controller().working("A")).toBe(false);
      await act(async () => controller().start(sound("B")));
      expect(controller().holdFor(sound("B"))).toBe("elsewhere");
      expect(controller().errorFor("B")).toBeUndefined();
    } finally {
      vi.useRealTimers();
      await panel.unmount();
    }
  });
  it("picks unfinished sounds up again after the page went away, and forgets finished ones", async () => {
    const stored = new Map<string, string>();
    const tab = {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => stored.set(key, value),
      removeItem: (key: string) => stored.delete(key),
    };
    vi.stubGlobal("sessionStorage", tab);
    const ids = [1, 2, 3].map((n) => `22222222-2222-4222-8222-22222222222${n}`);
    const asked: string[] = [];
    let first = deferredResponse();
    const request = vi.fn<ResearchRequest>(async (path, init) => {
      if (path.endsWith("local-processing"))
        return Response.json(policy("automatic"));
      if (init?.method === "POST") {
        asked.push(path.split("/").at(-2)!);
        return asked.length === 1 ? first.promise : Response.json(pending);
      }
      // The third is a private file: its original has to be opened again.
      return Response.json(path.endsWith(ids[2]!) ? file : url);
    });
    try {
      const left = await mount(request);
      await act(async () => {
        for (const name of ids) left.controller().start(sound(name));
      });
      expect(asked).toEqual([ids[0]]);
      await left.panel.unmount();
      // Unmounting the test page also takes its globals away.
      vi.stubGlobal("sessionStorage", tab);
      asked.length = 0;
      first = deferredResponse();
      const back = await mount(request);
      try {
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(asked).toEqual([ids[0]]);
          expect(back.controller().working(ids[1]!)).toBe(true);
        });
        await act(async () => first.resolve(Response.json(pending)));
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(asked).toEqual([ids[0], ids[1]]);
          expect([...stored]).toEqual([]);
        });
      } finally {
        await back.panel.unmount();
      }
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

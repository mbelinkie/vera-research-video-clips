import {
  ProjectDraftContext,
  ProjectDraftRegistry,
} from "./project-expiry-drafts.tsx";
import { act } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import {
  LibrarySourceSchema,
  LibraryItemSchema,
  ProjectKeywordCatalogSchema,
} from "@research-video/contracts";
import { normalizeGeneratedTranscript } from "@research-video/transcript";
import { AddAudioFields } from "./add-source-panels.tsx";
import { addAudio, emptyAddDetails } from "./add-source-intake.ts";
import {
  AudioWorkspace,
  AudioTranscriptStatus,
  parseSoundTime,
  audioKeywordHits,
} from "./audio-workspace.tsx";
import { useAudioTranscriptController } from "./audio-transcript-controller.ts";
import { renderPanel, deferredResponse } from "./test-support/render-panel.ts";
import type { AudioSelectionTarget } from "./source-route.ts";
import type { ResearchRequest } from "./research-library-data.ts";

const projectId = "11111111-1111-4111-8111-111111111111";
const sourceId = "22222222-2222-4222-8222-222222222222";
const userId = "33333333-3333-4333-8333-333333333333";
const time = "2026-12-15T00:00:00.000Z";
const sha256 = "a".repeat(64);
const source = LibrarySourceSchema.parse({
  id: sourceId,
  projectId,
  version: 1,
  kind: "audio",
  bibliography: { title: { value: "Synthetic audio", state: "confirmed" } },
  details: { role: "speech" },
});
const saved = LibraryItemSchema.parse({
  id: "44444444-4444-4444-8444-444444444444",
  projectId,
  sourceId,
  createdBy: userId,
  kind: "audio",
  version: 1,
  createdAt: time,
  updatedAt: time,
  notes: "",
  topics: ["Field recording"],
  content: {
    title: "Previously logged",
    startMs: 500,
    endMs: 1200,
    role: "music",
  },
});
const speech = {
  audioSha256: sha256,
  language: "en",
  model: "synthetic",
  segments: [
    { startMs: 500, endMs: 1200, text: "Maple trees." },
    { startMs: 1400, endMs: 1800, text: "Maple leaves." },
  ],
};
const manifest = {
  durationMs: 12000,
  peaks: Array.from({ length: 256 }, () => 0.4),
  origin: { kind: "url" },
  playbackDurationMs: 12000,
  playbackSha256: sha256,
  mimeType: "audio/wav",
};
const keyword = {
  id: "55555555-5555-4555-8555-555555555555",
  projectId,
  label: "Maple",
  enabled: true,
  version: 1,
  createdBy: { userId, handle: "researcher", displayName: "Researcher" },
  createdAt: time,
  updatedAt: time,
  matchCount: 100,
  sourceCount: 20,
  aliases: [
    {
      id: "66666666-6666-4666-8666-666666666666",
      projectId,
      keywordId: "55555555-5555-4555-8555-555555555555",
      language: "en",
      phrase: "Maple",
      normalizedPhrase: "maple",
      enabled: true,
      version: 1,
      createdBy: { userId, handle: "researcher", displayName: "Researcher" },
      createdAt: time,
      updatedAt: time,
    },
  ],
};
function keywordCatalog() {
  return ProjectKeywordCatalogSchema.parse({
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
    suggestions: [],
    keywords: [keyword],
  });
}
function workspace(
  request: ResearchRequest,
  canWrite: boolean,
  openSelection?: AudioSelectionTarget,
  onLogged = vi.fn(),
  version = source.version,
) {
  return (
    <AudioWorkspace
      request={request}
      source={{ ...source, version }}
      canWrite={canWrite}
      userId={userId}
      file={undefined}
      onRelinked={vi.fn()}
      onLogged={onLogged}
      openSelection={openSelection}
    />
  );
}
function fakeRead(
  transcript: () => Promise<Response>,
  wrongFirstReceipt = false,
) {
  let writes = 0;
  return vi.fn<ResearchRequest>(async (path, init) => {
    if (path.endsWith("/items") && init?.method === "POST") {
      const body = JSON.parse(String(init.body));
      writes++;
      return Response.json({
        ...saved,
        content:
          wrongFirstReceipt && writes === 1
            ? { ...body.content, endMs: body.content.endMs - 1 }
            : body.content,
        topics: body.topics,
        notes: body.notes,
      });
    }
    if (path.endsWith("/transcript")) return transcript();
    if (path.endsWith("/playback"))
      return new Response(new Blob(["synthetic"], { type: "audio/wav" }));
    if (path.endsWith("/keywords")) return Response.json(keywordCatalog());
    if (path.includes("/items?")) return Response.json([saved]);
    if (path.endsWith("/members") || path.endsWith("/clip-tags"))
      return Response.json([]);
    if (path.endsWith("/waveform")) return Response.json({ detail: null });
    if (path.endsWith("/audio/" + sourceId)) return Response.json(manifest);
    throw new Error("Unexpected request " + path);
  });
}
describe("approved Sound layout values", () => {
  it("counts actual matches, not project-wide counters or design examples", async () => {
    const transcript = await normalizeGeneratedTranscript({
      videoId: sourceId,
      language: speech.language,
      model: speech.model,
      provider: "whisper.cpp",
      segments: speech.segments,
    });
    expect(
      audioKeywordHits(transcript, ["Maple", "Oak"]).map(
        ({ label, matches }) => [label, matches.length],
      ),
    ).toEqual([
      ["Maple", 2],
      ["Oak", 0],
    ]);
    expect(audioKeywordHits(undefined, ["Maple"])[0]?.matches).toEqual([]);
  });
  it("shows dark status content, with retry only for a failed read", () => {
    const pending = renderToStaticMarkup(
      <AudioTranscriptStatus error={undefined} onRetry={vi.fn()} />,
    );
    expect(pending).toContain("Transcript pending");
    expect(pending).not.toContain("Try again");
    expect(pending).not.toContain("audio-speech");
    // Never "VERA is writing" while nothing here is.
    for (const [hold, words] of [
      ["paused", "are paused for this project"],
      ["elsewhere", "Open this sound there"],
      ["original", "needs the original file"],
      // #1078 relies on this exact sentence.
      [
        "file",
        "This recording stays on its owner’s computer, so the Mac app writes out the words. Open this sound there and choose Find the file…, and they’ll appear here for everyone.",
      ],
      [
        "waiting",
        "VERA isn’t writing out the words yet. They’ll appear here when they’re ready. You can listen now.",
      ],
    ] as const) {
      const waiting = renderToStaticMarkup(
        <AudioTranscriptStatus
          error={undefined}
          hold={hold}
          onRetry={vi.fn()}
        />,
      );
      expect(waiting).toContain("Transcript pending");
      expect(waiting).toContain(words);
      expect(waiting).not.toContain("is writing");
    }
    const failed = renderToStaticMarkup(
      <AudioTranscriptStatus error="read failed" onRetry={vi.fn()} />,
    );
    expect(failed).toContain("Transcript unavailable");
    expect(failed).toContain("Try again");
  });
  it("keeps the player, writer form and saved list mounted as words arrive", async () => {
    const pending = deferredResponse();
    const request = fakeRead(() => pending.promise);
    const panel = await renderPanel(workspace(request, true));
    try {
      const left = panel.find(".audio-transcript-pane");
      const right = panel.find(".audio-right-pane");
      const form = panel.find("form.audio-form");
      const player = panel.find(".audio-player");
      expect(left.textContent).toContain("Transcript pending");
      expect(left.querySelector(".audio-speech")).toBeNull();
      expect(right.textContent).toContain("Previously logged");
      expect(right.textContent).toContain("Music");
      expect(panel.host.querySelector("select")).toBeNull();
      await act(async () =>
        pending.resolve(Response.json({ transcript: speech })),
      );
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(left.querySelector(".audio-speech")?.textContent).toContain(
          "Maple",
        );
        expect(left.querySelector(".audio-keywords")?.textContent).toContain(
          "Maple 2",
        );
      });
      expect(panel.find(".audio-transcript-pane")).toBe(left);
      expect(panel.find(".audio-right-pane")).toBe(right);
      expect(panel.find("form.audio-form")).toBe(form);
      expect(panel.find(".audio-player")).toBe(player);
      expect(left.querySelector(".audio-speech")?.textContent).toContain(
        "Maple",
      );
      expect(left.querySelector(".audio-keywords")?.textContent).toContain(
        "Maple",
      );
      expect(left.querySelector(".audio-keywords")?.textContent).not.toContain(
        "100",
      );
      expect(
        left.querySelector('[aria-label="Search transcript"]'),
      ).not.toBeNull();
      expect(right.textContent).toContain("Previously logged");
      await act(async () => {
        panel.type(
          panel.find<HTMLInputElement>('form input[name="clip-name"]'),
          "New clip",
        );
        panel.type(
          panel.find<HTMLInputElement>('input[name="speaker"]'),
          "  Speaker  ",
        );
        panel.type(panel.find<HTMLTextAreaElement>("textarea"), "A note");
      });
      await act(async () => {
        form.dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        );
      });
      const write = request.mock.calls.find(
        ([path, init]) => path.endsWith("/items") && init?.method === "POST",
      );
      expect(write).toBeDefined();
      expect(JSON.parse(String(write?.[1]?.body))).toMatchObject({
        content: {
          title: "New clip",
          startMs: 0,
          endMs: 12000,
          speaker: "Speaker",
        },
        notes: "A note",
        kind: "audio",
        sourceId,
      });
      expect(JSON.parse(String(write?.[1]?.body)).content).not.toHaveProperty(
        "role",
      );
    } finally {
      await panel.unmount();
    }
  });
  it("keeps an audio note protected across a citation revision", async () => {
    const request = fakeRead(async () => Response.json({ transcript: null }));
    const registry = new ProjectDraftRegistry();
    const view = (version: number) => (
      <ProjectDraftContext.Provider value={registry}>
        {workspace(request, true, undefined, undefined, version)}
      </ProjectDraftContext.Provider>
    );
    const panel = await renderPanel(view(1));
    try {
      await act(async () =>
        panel.type(
          panel.find<HTMLTextAreaElement>('textarea[name="note"]'),
          "Audio note",
        ),
      );
      expect(registry.hasUnsaved()).toBe(true);
      await panel.rerender(view(2));
      expect(registry.hasUnsaved()).toBe(true);
      registry.retainForNavigation();
    } finally {
      await panel.unmount();
    }
    const restored = await renderPanel(view(3));
    try {
      expect(
        restored.find<HTMLTextAreaElement>('textarea[name="note"]').value,
      ).toBe("Audio note");
    } finally {
      await restored.unmount();
    }
  });
  it("rejects a wrong range receipt, retaining the same retry key until a verified save", async () => {
    const request = fakeRead(
      async () => Response.json({ transcript: null }),
      true,
    );
    const logged = vi.fn();
    const registry = new ProjectDraftRegistry();
    const panel = await renderPanel(
      <ProjectDraftContext.Provider value={registry}>
        {workspace(request, true, undefined, logged)}
      </ProjectDraftContext.Provider>,
    );
    try {
      await act(async () =>
        panel.click(panel.find('[aria-label="In a little later"]')),
      );
      expect(registry.hasUnsaved()).toBe(true);
      const form = panel.find("form.audio-form");
      await act(async () =>
        panel.type(
          panel.find<HTMLInputElement>('form input[name="clip-name"]'),
          "A clip",
        ),
      );
      const submit = () =>
        form.dispatchEvent(
          new window.Event("submit", { bubbles: true, cancelable: true }),
        );
      await act(async () => {
        submit();
      });
      expect(panel.host.textContent).toContain(
        "The saved audio selection did not match",
      );
      expect(logged).not.toHaveBeenCalled();
      expect(registry.hasUnsaved()).toBe(true);
      await act(async () => {
        submit();
      });
      const writes = request.mock.calls
        .filter(
          ([path, init]) => path.endsWith("/items") && init?.method === "POST",
        )
        .map(([, init]) => JSON.parse(String(init?.body)));
      expect(writes).toHaveLength(2);
      expect(writes[1]).toEqual(writes[0]);
      expect(logged).toHaveBeenCalledOnce();
      expect(panel.host.textContent).toContain("Audio selection saved.");
      expect(registry.hasUnsaved()).toBe(false);
    } finally {
      await panel.unmount();
    }
  });
  it("opens a verified range once, allows local edits, then accepts a distinct intent", async () => {
    const request = fakeRead(async () => Response.json({ transcript: null }));
    const target: AudioSelectionTarget = {
      kind: "audio_selection",
      intentId: "first",
      projectId,
      sourceId,
      itemId: saved.id,
      startMs: 500,
      endMs: 1200,
    };
    const panel = await renderPanel(workspace(request, true, target));
    try {
      const bound = () =>
        panel.find('[aria-label="In handle"]').getAttribute("aria-valuenow");
      expect(bound()).toBe("500");
      await act(async () =>
        panel.click(panel.find('[aria-label="In a little later"]')),
      );
      expect(bound()).toBe("600");
      await panel.rerender(workspace(request, true, { ...target }));
      expect(bound()).toBe("600");
      await panel.rerender(
        workspace(request, true, {
          ...target,
          intentId: "second",
          startMs: 800,
        }),
      );
      expect(bound()).toBe("800");
      expect(
        request.mock.calls.some(([, init]) => init?.method === "POST"),
      ).toBe(false);
      await panel.rerender(
        workspace(request, true, {
          ...target,
          intentId: "invalid",
          endMs: 12001,
        }),
      );
      expect(panel.host.textContent).toContain(
        "outside the known sound duration",
      );
    } finally {
      await panel.unmount();
    }
  });
  it("lets a Viewer read and listen without offering a clip form or role choices", async () => {
    const request = fakeRead(async () => Response.json({ transcript: speech }));
    const panel = await renderPanel(workspace(request, false));
    try {
      expect(panel.host.querySelector("form.audio-form")).toBeNull();
      expect(panel.host.querySelector("select")).toBeNull();
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(
          panel.host.querySelector(".audio-speech")?.textContent,
        ).toContain("Maple");
      });
      expect(panel.host.querySelector(".audio-player")).not.toBeNull();
      expect(panel.host.textContent).toContain("Previously logged");
    } finally {
      await panel.unmount();
    }
  });
});

describe("role-free audio intake", () => {
  it("does not render or initialize a source role choice", () => {
    const details = { ...emptyAddDetails(), title: "Synthetic" };
    expect(details).not.toHaveProperty("role");
    for (const file of [false, true]) {
      const markup = renderToStaticMarkup(
        <AddAudioFields
          file={file}
          details={details}
          busy={false}
          onChange={vi.fn()}
          onEnter={vi.fn()}
        />,
      );
      expect(markup).toContain("Source name");
      expect(markup).not.toContain("Source role");
      expect(markup).not.toContain("adda-role");
      expect(markup).not.toContain("<select");
    }
  });
  it("sends a roleless URL import even with a restored old role draft, keeping legacy source reads", async () => {
    const request = vi.fn<ResearchRequest>(async () => Response.json(source));
    const details = {
      ...emptyAddDetails(),
      title: "  Synthetic  ",
      role: "speech",
    };
    await expect(
      addAudio(
        {
          request,
          projectId,
          key: "audio-intent",
          signal: new AbortController().signal,
        },
        "https://example.test/sound.wav",
        details,
      ),
    ).resolves.toMatchObject({ id: sourceId });
    const payload = JSON.parse(String(request.mock.calls[0]?.[1]?.body));
    expect(payload).toEqual({
      title: "Synthetic",
      url: "https://example.test/sound.wav",
      idempotencyKey: "audio-intent",
    });
    expect(source.details).toHaveProperty("role", "speech");
  });
});

describe("live automatic Sound workspace", () => {
  const policy = {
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
  };
  function Mounted({
    request,
    canWrite,
    selected = source,
  }: {
    request: ResearchRequest;
    canWrite: boolean;
    selected?: typeof source;
  }) {
    const controller = useAudioTranscriptController(
      request,
      projectId,
      userId,
      canWrite,
      false,
    );
    return (
      <AudioWorkspace
        request={request}
        source={selected}
        canWrite={canWrite}
        userId={userId}
        file={undefined}
        onRelinked={vi.fn()}
        onLogged={vi.fn()}
        transcriptController={controller}
      />
    );
  }
  it("starts pending audio automatically, refreshes ready words and preserves the log form", async () => {
    let state = "pending";
    const recognizing = deferredResponse();
    const base = fakeRead(async () =>
      Response.json({ transcript: state === "ready" ? speech : null }),
    );
    const request = vi.fn<ResearchRequest>(async (path, init, target) => {
      if (path.endsWith("/local-processing")) return Response.json(policy);
      if (path.endsWith("/transcript/status"))
        return Response.json({
          state,
          active: false,
          attempt: state === "pending" ? 0 : 1,
        });
      if (path.endsWith("/transcript") && init?.method === "POST") {
        const response = await recognizing.promise;
        state = "ready";
        return response;
      }
      return base(path, init, target);
    });
    const panel = await renderPanel(<Mounted request={request} canWrite />);
    try {
      const form = panel.find("form.audio-form");
      await vi.waitFor(() =>
        expect(
          request.mock.calls.filter(([, init]) => init?.method === "POST"),
        ).toHaveLength(1),
      );
      await act(async () => recognizing.resolve(Response.json(speech)));
      await vi.waitFor(async () => {
        await act(async () => {});
        expect(
          panel.host.querySelector(".audio-speech")?.textContent,
        ).toContain("Maple");
      });
      expect(panel.find("form.audio-form")).toBe(form);
      expect(
        request.mock.calls.filter(([, init]) => init?.method === "POST"),
      ).toHaveLength(1);
    } finally {
      await panel.unmount();
    }
  });
  it("a Viewer reads durable silence but never starts recognition or sees a mutation retry", async () => {
    const base = fakeRead(async () => Response.json({ transcript: null }));
    const request = vi.fn<ResearchRequest>(async (path, init, target) =>
      path.endsWith("/transcript/status")
        ? Response.json({ state: "no_speech", active: false, attempt: 1 })
        : base(path, init, target),
    );
    const panel = await renderPanel(
      <Mounted request={request} canWrite={false} />,
    );
    try {
      await vi.waitFor(() =>
        expect(panel.host.textContent).toContain("No speech"),
      );
      expect(panel.host.querySelector("form.audio-form")).toBeNull();
      expect(panel.host.textContent).not.toContain("Try again");
      expect(
        request.mock.calls.some(([, init]) => init?.method === "POST"),
      ).toBe(false);
      expect(
        request.mock.calls.some(([path]) => path.endsWith("local-processing")),
      ).toBe(false);
    } finally {
      await panel.unmount();
    }
  });
  it("tells a Viewer that VERA is writing out the words only while a device is", async () => {
    for (const active of [false, true]) {
      const base = fakeRead(async () => Response.json({ transcript: null }));
      const status = deferredResponse();
      const request = vi.fn<ResearchRequest>(async (path, init, target) =>
        path.endsWith("/transcript/status")
          ? status.promise
          : base(path, init, target),
      );
      const panel = await renderPanel(
        <Mounted request={request} canWrite={false} />,
      );
      try {
        await act(async () =>
          status.resolve(
            Response.json({
              state: "pending",
              active,
              attempt: active ? 1 : 0,
            }),
          ),
        );
        await vi.waitFor(() =>
          expect(panel.find(".audio-transcript-status").textContent).toContain(
            active
              ? "VERA is writing out the words."
              : "VERA isn’t writing out the words yet.",
          ),
        );
        expect(
          request.mock.calls.some(([, init]) => init?.method === "POST"),
        ).toBe(false);
      } finally {
        await panel.unmount();
      }
    }
  });
  it("does not auto-retry terminal recognition failure; retry is a distinct action", async () => {
    const base = fakeRead(async () => Response.json({ transcript: null }));
    let state = "unavailable";
    const request = vi.fn<ResearchRequest>(async (path, init, target) => {
      if (path.endsWith("/local-processing")) return Response.json(policy);
      if (path.endsWith("/transcript/status"))
        return Response.json({ state, active: false, attempt: 1 });
      if (path.endsWith("/transcript") && init?.method === "POST") {
        state = "no_speech";
        return Response.json(null);
      }
      return base(path, init, target);
    });
    const panel = await renderPanel(<Mounted request={request} canWrite />);
    try {
      await vi.waitFor(() =>
        expect(panel.host.textContent).toContain("Transcript unavailable"),
      );
      expect(
        request.mock.calls.some(([, init]) => init?.method === "POST"),
      ).toBe(false);
      await act(async () => panel.click(panel.button("Try again")));
      await vi.waitFor(() =>
        expect(panel.host.textContent).toContain("No speech"),
      );
      const writes = request.mock.calls.filter(
        ([, init]) => init?.method === "POST",
      );
      expect(writes).toHaveLength(1);
      expect(JSON.parse(String(writes[0]?.[1]?.body))).toEqual({
        mode: "url",
        retry: true,
      });
    } finally {
      await panel.unmount();
    }
  });
  it("one missing-original notice remains read-only for Viewer and uses checksum picker for writer", async () => {
    const base = fakeRead(async () => Response.json({ transcript: speech }));
    const request = vi.fn<ResearchRequest>(async (path, init, target) =>
      path.endsWith("/audio/" + sourceId)
        ? Response.json({
            ...manifest,
            origin: { kind: "file", originalSha256: sha256 },
            playbackDurationMs: 1000,
          })
        : base(path, init, target),
    );
    const viewer = await renderPanel(
      <Mounted request={request} canWrite={false} />,
    );
    try {
      await vi.waitFor(() =>
        expect(
          viewer.host.querySelectorAll(".audio-missing-original"),
        ).toHaveLength(1),
      );
      expect(viewer.host.textContent).not.toContain("Find the file");
      expect(viewer.host.textContent).not.toContain("Relink the original for");
    } finally {
      await viewer.unmount();
    }
    const writer = await renderPanel(<Mounted request={request} canWrite />);
    try {
      await vi.waitFor(() =>
        expect(
          writer.host.querySelectorAll(".audio-missing-original"),
        ).toHaveLength(1),
      );
      expect(writer.button("Find the file…")).toBeDefined();
      expect(writer.host.querySelector("form.audio-form")).toBeNull();
      expect(writer.host.textContent).toContain("Find the file first");
      expect(writer.host.textContent).not.toContain("Play selection");
      expect(writer.host.textContent).not.toContain("Fit selection");
      expect(
        writer.host
          .querySelector(".audio-overview")
          ?.getAttribute("aria-valuemax"),
      ).toBe("12000");
      // Opens on the part that still plays; the strip shows the whole sound.
      expect(
        writer.host.querySelector(".audio-window-start")?.textContent,
      ).toBe("0:00.0");
      expect(writer.host.querySelector(".audio-window-end")?.textContent).toBe(
        "0:01.0",
      );
      expect(writer.host.querySelector(".audio-range-handle")).toBeNull();
      expect(writer.host.querySelector(".audio-saved-play")).toBeNull();
      expect(writer.host.querySelector('input[type="file"]')).not.toBeNull();
    } finally {
      await writer.unmount();
    }
  });
});

describe("Sound time entry", () => {
  it("accepts exact minutes and seconds without losing sub-second precision", () => {
    expect(parseSoundTime("1:10.4")).toBe(70400);
    expect(parseSoundTime("0:04.125")).toBe(4125);
    expect(parseSoundTime("70.4")).toBe(70400);
    for (const value of ["", "-1", "0:60", "1:10.1234", "1e3", "abc"])
      expect(parseSoundTime(value)).toBeNaN();
  });
});

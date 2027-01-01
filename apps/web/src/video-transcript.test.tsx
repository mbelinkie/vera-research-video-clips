import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import {
  NormalizedTranscriptSchema,
  type TranscriptSelection,
} from "@research-video/contracts";

import {
  selectionFromCaptureWords,
  transcriptText,
} from "./lifted/video-transcript-values.ts";
import {
  keywordPhrasesFor,
  type ProjectKeywordPhrase,
} from "./project-keyword-phrases.ts";
import { renderPanel } from "./test-support/render-panel.ts";
import { VideoTranscript } from "./video-transcript.tsx";

const id = (n: number) =>
  "11111111-1111-4111-8111-" + n.toString(16).padStart(12, "0");
const line = "We measured canopy cover";
/** A caption whose words are known but not timed yet. */
const captions = NormalizedTranscriptSchema.parse({
  track: {
    id: id(1),
    videoId: "M7lc1UVf-VE",
    language: "en",
    kind: "english",
    source: "youtube-manual",
    provider: "fixture",
    timingPrecision: "cue",
    schemaVersion: 1,
    contentSha256: "a".repeat(64),
    version: 1,
  },
  segments: [
    {
      id: id(10),
      trackId: id(1),
      ordinal: 0,
      startMs: 0,
      endMs: 4_000,
      text: line,
    },
  ],
  tokens: line.split(" ").map((text, ordinal) => ({
    id: id(100 + ordinal),
    segmentId: id(10),
    ordinal,
    text,
  })),
});

let cleanup: (() => Promise<void>) | undefined;
afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** Two picks in one caption share its In and Out, so the marks alone cannot
 * say that the prepared text is out of date (#694 with #783). */
it("moves the highlight to other words picked from the same caption", async () => {
  const text = transcriptText(captions);
  const load = { state: "ready" as const, transcript: captions, text };
  const keywords: ProjectKeywordPhrase[] = [];
  const pick = (first: number, last: number) =>
    selectionFromCaptureWords(captions, text, first, last)!;
  const view = (selection: TranscriptSelection) => (
    <VideoTranscript
      load={load}
      keywords={keywords}
      clips={undefined}
      ph={0}
      playing={false}
      onSeek={vi.fn()}
      capture={{
        marks: {
          inMs: selection.transcriptStartMs,
          outMs: selection.transcriptEndMs,
        },
        selection,
        durationMs: 4_000,
        select: vi.fn(),
        clear: vi.fn(),
      }}
    />
  );
  const [first, second] = [pick(0, 1), pick(2, 3)];
  expect([second.transcriptStartMs, second.transcriptEndMs]).toEqual([
    first.transcriptStartMs,
    first.transcriptEndMs,
  ]);
  const panel = await renderPanel(view(first));
  cleanup = panel.unmount;
  const picked = () =>
    Array.from(panel.host.querySelectorAll<HTMLElement>("[data-c]"))
      .filter((run) => run.getAttribute("style")?.includes("#b9d3f5"))
      .map((run) => run.textContent)
      .join("");
  expect(picked()).toBe("We measured");
  await panel.rerender(view(second));
  expect(picked()).toBe("canopy cover");
});

/** #1008: a phrase set to one language is marked only in that language. */
it.each([
  { language: "en", marked: ["camera", "canopy"], none: "riptide" },
  { language: "es", marked: ["canopy", "pan"], none: "" },
])(
  "marks and counts only Any language and matching phrases in a $language transcript",
  async ({ language, marked, none }) => {
    const said = "Now pan the camera past the canopy";
    const transcript = NormalizedTranscriptSchema.parse({
      ...captions,
      track: { ...captions.track, language, kind: "original" },
      segments: [{ ...captions.segments[0], text: said }],
      tokens: said.split(" ").map((text, ordinal) => ({
        id: id(100 + ordinal),
        segmentId: id(10),
        ordinal,
        text,
      })),
    });
    const panel = await renderPanel(
      <VideoTranscript
        load={{
          state: "ready",
          transcript,
          text: transcriptText(transcript),
        }}
        keywords={[
          { phrase: "canopy", language: "mul" },
          { phrase: "pan", language: "es" },
          { phrase: "camera", language: "en" },
          { phrase: "riptide", language: "en" },
        ]}
        clips={undefined}
        ph={0}
        playing={false}
        onSeek={vi.fn()}
      />,
    );
    cleanup = panel.unmount;
    expect(
      Array.from(panel.host.querySelectorAll("button"))
        .map((button) => button.getAttribute("aria-label") ?? "")
        .filter((label) => label.includes("Jump to next"))
        .map((label) => label.split(",")[0])
        .sort(),
    ).toEqual(marked);
    expect(
      Array.from(panel.host.querySelectorAll<HTMLElement>("[data-c]"))
        .filter((run) =>
          run.getAttribute("style")?.replaceAll(" ", "").includes("weight:700"),
        )
        .map((run) => run.textContent!.trim())
        .sort(),
    ).toEqual(marked);
    expect(
      panel.host
        .querySelector('[title^="No hits here"]')
        ?.getAttribute("title") ?? "",
    ).toBe(`No hits here: ${none}`);
  },
);

it("marks only Any language phrases where the language is not known, such as a web page", () => {
  const phrases = [
    { phrase: "Bread", language: "mul" },
    { phrase: "bread", language: "en" },
    { phrase: "pan", language: "es" },
  ];
  expect(keywordPhrasesFor(phrases, undefined)).toEqual(["Bread"]);
  expect(keywordPhrasesFor(phrases, "en")).toEqual(["Bread"]);
  expect(keywordPhrasesFor(phrases, "ES")).toEqual(["Bread", "pan"]);
  // The same exact-tag rule as the match counts.
  expect(keywordPhrasesFor(phrases, "es-MX")).toEqual(["Bread"]);
});

it("reveals only a ready column, preserves the selected range and restarts its flash", async () => {
  const text = transcriptText(captions);
  const load = { state: "ready" as const, transcript: captions, text };
  const selection = selectionFromCaptureWords(captions, text, 0, 1)!;
  const cue = { current: undefined as ((ms: number) => void) | undefined };
  const select = vi.fn();
  const clear = vi.fn();
  const seek = vi.fn();
  const marks = { inMs: 0, outMs: 4000 };
  const capture = { marks, selection, durationMs: 4000, select, clear };
  const view = (
    current: import("./lifted/video-transcript-values.ts").TranscriptLoad,
    ph = 0,
  ) => (
    <VideoTranscript
      load={current}
      momentCueRef={cue}
      keywords={[]}
      clips={undefined}
      ph={ph}
      playing={false}
      onSeek={seek}
      capture={capture}
    />
  );
  const panel = await renderPanel(view({ state: "loading" }));
  cleanup = panel.unmount;
  expect(cue.current).toBeUndefined();
  await panel.rerender(view(load));
  expect(cue.current).toBeTypeOf("function");
  const runs = (color: string) =>
    Array.from(panel.host.querySelectorAll<HTMLElement>("[data-c]"))
      .filter((run) => run.getAttribute("style")?.includes(color))
      .map((run) => run.textContent)
      .join("");
  expect(runs("#f4e1b9")).toBe("");
  expect(runs("#b9d3f5")).toBe("We measured");
  // Linkedom has no browser range geometry. Stub only the measured rectangle.
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  vi.spyOn(document, "createRange").mockImplementation(
    () =>
      ({
        setStart() {},
        setEnd() {},
        getBoundingClientRect: () => ({ top: 200 }),
      }) as unknown as Range,
  );
  vi.useFakeTimers();
  await act(async () => cue.current?.(2000));
  expect(runs("#f4e1b9")).toBe(line);
  expect(runs("#b9d3f5")).toBe("We measured");
  await act(async () => vi.advanceTimersByTime(1000));
  expect(runs("#f4e1b9")).toBe("");
  await act(async () => cue.current?.(2000));
  expect(runs("#f4e1b9")).toBe(line);
  await act(async () => vi.advanceTimersByTime(500));
  expect(runs("#f4e1b9")).toBe(line);
  await panel.rerender(view(load, 2));
  expect(runs("#f4e1b9")).toBe(line);
  await act(async () => vi.advanceTimersByTime(150));
  expect(runs("#f4e1b9")).toBe("");
  expect(runs("#b9d3f5")).toBe("We measured");
  expect(marks).toEqual({ inMs: 0, outMs: 4000 });
  expect(select).not.toHaveBeenCalled();
  expect(clear).not.toHaveBeenCalled();
  expect(seek).not.toHaveBeenCalled();
  await act(async () => cue.current?.(2000));
  await panel.rerender(view({ ...load, text: transcriptText(captions) }));
  expect(runs("#f4e1b9")).toBe("");
  await panel.rerender(view({ state: "loading" }));
  expect(cue.current).toBeUndefined();
  await panel.rerender(view(load));
  expect(runs("#f4e1b9")).toBe("");
});

it("unregisters a ready moment callback during loading and does not replay it", async () => {
  const load = {
    state: "ready" as const,
    transcript: captions,
    text: transcriptText(captions),
  };
  const cue = { current: undefined as ((ms: number) => void) | undefined };
  const view = (
    current: import("./lifted/video-transcript-values.ts").TranscriptLoad,
  ) => (
    <VideoTranscript
      load={current}
      momentCueRef={cue}
      keywords={[]}
      clips={undefined}
      ph={0}
      playing={false}
      onSeek={vi.fn()}
    />
  );
  const panel = await renderPanel(view(load));
  cleanup = panel.unmount;
  expect(cue.current).toBeTypeOf("function");
  await panel.rerender(view({ state: "loading" }));
  expect(cue.current).toBeUndefined();
  await act(async () => cue.current?.(2_000));
  await panel.rerender(view(load));
  expect(cue.current).toBeTypeOf("function");
  expect(panel.host.querySelector('[data-c][style*="#f4e1b9"]')).toBeNull();
});

it("draws a late moment before measuring it once, not again on a paused tick or fade", async () => {
  const segments = Array.from({ length: 400 }, (_, ordinal) => ({
    id: id(1000 + ordinal),
    trackId: captions.track.id,
    ordinal,
    startMs: ordinal * 4000,
    endMs: ordinal * 4000 + 4000,
    text: `one two three four five six seven eight nine caption${ordinal}`,
  }));
  const transcript = NormalizedTranscriptSchema.parse({
    ...captions,
    segments,
    tokens: segments.flatMap((segment) =>
      segment.text.split(" ").map((text, ordinal) => ({
        id: id(10000 + segment.ordinal * 10 + ordinal),
        segmentId: segment.id,
        ordinal,
        text,
      })),
    ),
  });
  const load = {
    state: "ready" as const,
    transcript,
    text: transcriptText(transcript),
  };
  const cue = { current: undefined as ((ms: number) => void) | undefined };
  const seek = vi.fn();
  const view = (ph: number) => (
    <VideoTranscript
      load={load}
      momentCueRef={cue}
      keywords={[]}
      clips={undefined}
      ph={ph}
      playing={false}
      onSeek={seek}
    />
  );
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const panel = await renderPanel(view(0));
  cleanup = panel.unmount;
  expect(panel.host.textContent).not.toContain("caption390");
  vi.stubGlobal("NodeFilter", { SHOW_TEXT: 4 });
  const measuredNode = vi.fn();
  const measure = vi.fn(() => ({ top: 1000 }));
  vi.spyOn(document, "createRange").mockImplementation(
    () =>
      ({
        setStart: measuredNode,
        setEnd() {},
        getBoundingClientRect: measure,
      }) as unknown as Range,
  );
  await act(async () => {
    cue.current?.(390 * 4000 + 1000);
    // The event may precede a slow full-draw commit by more than the amber
    // interval. None of that time should consume the visible flash.
    vi.advanceTimersByTime(700);
  });
  expect(panel.host.textContent).toContain("caption390");
  expect(panel.host.querySelector('[data-c][style*="#f4e1b9"]')).not.toBeNull();
  expect(measure).toHaveBeenCalledTimes(1);
  expect(measuredNode.mock.calls[0]![0].textContent).toContain("caption390");
  await panel.rerender(view(1561));
  await act(async () => vi.advanceTimersByTime(649));
  expect(panel.host.querySelector('[data-c][style*="#f4e1b9"]')).not.toBeNull();
  await act(async () => vi.advanceTimersByTime(1));
  expect(panel.host.querySelector('[data-c][style*="#f4e1b9"]')).toBeNull();
  await act(async () => vi.advanceTimersByTime(1250));
  expect(measure).toHaveBeenCalledTimes(1);
  expect(seek).not.toHaveBeenCalled();
});

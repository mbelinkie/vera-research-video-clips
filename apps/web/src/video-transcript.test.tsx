import { afterEach, expect, it, vi } from "vitest";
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

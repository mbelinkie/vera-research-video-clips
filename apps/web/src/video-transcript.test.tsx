import { afterEach, expect, it, vi } from "vitest";
import {
  NormalizedTranscriptSchema,
  type TranscriptSelection,
} from "@research-video/contracts";

import {
  selectionFromCaptureWords,
  transcriptText,
} from "./lifted/video-transcript-values.ts";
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
  const keywords: string[] = [];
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

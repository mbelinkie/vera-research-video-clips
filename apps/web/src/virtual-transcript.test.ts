import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

import { VirtualTranscript } from "./virtual-transcript.tsx";

it("labels untimed words with hosted cue timing and desktop estimated timing", () => {
  const props = {
    segments: [
      {
        id: "cue",
        trackId: "track",
        ordinal: 0,
        startMs: 1_000,
        endMs: 5_000,
        text: "one two",
      },
    ],
    tokens: [
      { id: "first", segmentId: "cue", ordinal: 0, text: "one" },
      { id: "second", segmentId: "cue", ordinal: 1, text: "two" },
    ],
    follow: false,
    onFollowSuspended: () => {},
    onSeek: () => {},
    onSelect: () => {},
  };
  const secondWordTitle = (markup: string) =>
    markup.match(/data-transcript-token-id="second"[^>]*title="([^"]+)"/)?.[1];

  const desktop = renderToStaticMarkup(
    createElement(VirtualTranscript, { ...props, onPlayFromToken: () => {} }),
  );
  expect(secondWordTitle(desktop)).toBe("Estimated word position 0:03");

  const hosted = renderToStaticMarkup(
    createElement(VirtualTranscript, { ...props, onActivateToken: () => {} }),
  );
  expect(secondWordTitle(hosted)).toBe("Cue-level timing");
});

import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";

import {
  languageName,
  translationProgress,
  TranslationStrip,
} from "./translation-offer.tsx";

const tenMinutes = 600_000;

describe("the translation strip", () => {
  it("names languages in English", () => {
    expect(languageName("ko")).toBe("Korean");
    expect(languageName("pt-BR")).toBe("Portuguese");
  });

  it.each([true, false])(
    "shows a static paused strip (canWrite=%s)",
    (canWrite) => {
      const markup = renderToStaticMarkup(
        createElement(TranslationStrip, {
          lengthMs: tenMinutes,
          offer: {
            status: {
              language: "ko",
              languageName: "Korean",
              state: "paused",
              // Even if a response contains old progress, do not display it.
              progress: { percent: 50, reachedMs: 420_000, elapsedMs: 420_000 },
            },
            canWrite,
            busy: false,
            error: "",
            start() {},
            cancel() {},
            addSubtitles() {},
          },
        }),
      );
      expect(markup).toContain("Translation is paused");
      expect(markup).not.toMatch(/progressbar|Translating to English|min left/);
      expect(markup).not.toMatch(/Translate to English|Add English subtitles/);
      if (canWrite) expect(markup).toContain(">Cancel</button>");
      else expect(markup).not.toContain("<button");
    },
  );

  const at = (percent: number, reachedMs: number, elapsedMs = reachedMs) =>
    translationProgress({ percent, reachedMs, elapsedMs }, tenMinutes);

  it("gives no time until a part has been translated", () => {
    expect(translationProgress(undefined, tenMinutes)).toEqual({ progress: 0 });
  });

  it("works out the time left from the pace so far", () => {
    expect(at(25, 120_000)).toEqual({
      left: "about 6 min left",
      progress: 0.25,
    });
    // The same point reached at a third of the speed.
    expect(at(25, 360_000).left).toBe("about 18 min left");
    expect(at(25, 240_000, 288_000).left).toBe("about 11 min left");
  });

  it("adds time while the next part is overdue", () => {
    // 5% parts at 24 s each: 30% was due at 144 s.
    expect(at(25, 120_000, 144_000)).toEqual({
      left: "about 6 min left",
      progress: 0.25,
    });
    expect(at(25, 120_000, 300_000)).toEqual({
      left: "about 14 min left",
      progress: 0.25,
    });
  });

  it("keeps adding time while the last part is overdue", () => {
    // Two of three parts in 2 minutes, so the last was due at 3.
    const lastPart = (elapsedMs: number) =>
      translationProgress(
        { percent: 66, reachedMs: 120_000, elapsedMs },
        90_000,
      ).left;
    expect(lastPart(120_000)).toBe("about 1 min left");
    expect(lastPart(300_000)).toBe("about 2 min left");
    expect(lastPart(420_000)).toBe("about 4 min left");
    expect(lastPart(600_000)).toBe("about 7 min left");
  });

  it("never moves the bar back when a part ends short of where it was due", () => {
    const bar = (percent: number, reachedMs: number, elapsedMs: number) =>
      translationProgress({ percent, reachedMs, elapsedMs }, 120_000).progress;
    expect(bar(24, 60_000, 60_000)).toBe(0.24);
    expect(bar(24, 60_000, 135_000)).toBe(0.24);
    expect(bar(46, 135_000, 135_000)).toBe(0.46);
  });

  it("is almost done once all the speech is worked through", () => {
    expect(at(100, 480_000)).toEqual({ left: "almost done", progress: 0.95 });
  });
});

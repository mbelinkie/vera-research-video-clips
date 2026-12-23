import { describe, expect, it } from "vitest";

import { languageName, translationProgress } from "./translation-offer.tsx";

const tenMinutes = 600_000;

describe("the translation strip", () => {
  it("names languages in English", () => {
    expect(languageName("ko")).toBe("Korean");
    expect(languageName("pt-BR")).toBe("Portuguese");
  });

  it("estimates the time left from the video's length", () => {
    expect(translationProgress(0, tenMinutes)).toEqual({
      left: "about 14 min left",
      progress: 0,
    });
    expect(translationProgress(420_000, tenMinutes)).toEqual({
      left: "about 7 min left",
      progress: 0.5,
    });
  });

  it("stops promising a time once the estimate has passed", () => {
    const late = translationProgress(900_000, tenMinutes);
    expect(late).toEqual({ left: "should be done soon", progress: 0.95 });
    expect(translationProgress(3_600_000, tenMinutes).left).toBe(
      "taking longer than usual",
    );
  });
});

import { describe, expect, it } from "vitest";

import { ClipVideoSnapshotSchema, youTubeClipVideoSnapshot } from "./index.ts";

describe("youTubeClipVideoSnapshot", () => {
  it("builds the legacy clip video snapshot from a provider-neutral media id", () => {
    const snapshot = youTubeClipVideoSnapshot({
      providerMediaId: "dQw4w9WgXcQ",
      canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      title: "Hearing",
      sourceLanguage: "en",
    });
    expect(ClipVideoSnapshotSchema.parse(snapshot)).toEqual(snapshot);
    expect(Object.values(snapshot)).toContain("dQw4w9WgXcQ");
    expect(snapshot).toMatchObject({
      canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
      title: "Hearing",
      sourceLanguage: "en",
    });
  });

  it("omits an unknown source language and rejects an empty media id", () => {
    expect(
      youTubeClipVideoSnapshot({
        providerMediaId: "abc",
        canonicalUrl: "https://www.youtube.com/watch?v=abc",
        title: "T",
      }),
    ).not.toHaveProperty("sourceLanguage");
    expect(() =>
      youTubeClipVideoSnapshot({
        providerMediaId: "",
        canonicalUrl: "https://www.youtube.com/watch?v=abc",
        title: "T",
      }),
    ).toThrow();
  });
});

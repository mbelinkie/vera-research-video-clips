import { describe, expect, it } from "vitest";

import {
  ClipVideoSnapshotSchema,
  clipExportProviderMediaId,
  confirmedClipExportSourceRights,
  youTubeClipVideoSnapshot,
} from "./index.ts";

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

describe("legacy clip export compatibility", () => {
  it("preserves the exact saved identity and unchanged rights wire shape for legacy IDs", () => {
    const video = { youtubeVideoId: "legacy-id" };
    expect(clipExportProviderMediaId(video)).toBe("legacy-id");
    expect(confirmedClipExportSourceRights(video)).toEqual({
      schemaVersion: 1,
      source: "youtube",
      youtubeVideoId: "legacy-id",
      confirmation: "authorized_to_process",
      disclosureVersion: 1,
    });
  });

  it("does not replace the legacy identity with a different provider identity or relax rights validation", () => {
    const video = {
      youtubeVideoId: "legacy-id",
      sourceIdentity: { providerMediaId: "different-id" },
    };
    expect(clipExportProviderMediaId(video)).toBe("legacy-id");
    expect(confirmedClipExportSourceRights(video).youtubeVideoId).toBe(
      "legacy-id",
    );
    expect(() =>
      confirmedClipExportSourceRights({ youtubeVideoId: "" }),
    ).toThrow();
    expect(() =>
      confirmedClipExportSourceRights({ youtubeVideoId: "x".repeat(65) }),
    ).toThrow();
  });
});

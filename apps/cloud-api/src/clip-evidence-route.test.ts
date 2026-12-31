import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";

import type { SharedProjectCatalog } from "@research-video/catalog";
import {
  ClipEvidenceTracksResponseSchema,
  PublishedClipEvidenceTracksSchema,
} from "@research-video/contracts";
import { normalizeTranscriptFixture } from "@research-video/transcript";
import cue from "../../../tests/fixtures/transcripts/english-cue.json" with { type: "json" };
import { createCloudApi } from "./app.ts";

it("packs the catalog's verified transcript without validating it a second time", async () => {
  const english = normalizeTranscriptFixture({
    ...cue,
    track: { ...cue.track, videoId: "M7lc1UVf-VE", kind: "english" },
  });
  const projectId = randomUUID();
  const actor = { userId: randomUUID(), externalSubject: "fixture:reader" };
  const published = {
    transcriptVersionId: randomUUID(),
    preferredLanguage: "en",
    english,
    original: english,
  };
  const readPublishedClipEvidenceTracks = vi.fn(async () => published);
  const app = createCloudApi({
    catalog: {
      readPublishedClipEvidenceTracks,
    } as unknown as SharedProjectCatalog,
    authenticate: async () => actor,
  });
  const validate = vi.spyOn(PublishedClipEvidenceTracksSchema, "parse");
  try {
    const url = `/api/projects/${projectId}/transcripts/clip-evidence/${english.track.videoId}`;
    const compact = await app.inject({ url: url + "?form=compact" });
    expect(compact.statusCode).toBe(200);
    expect(readPublishedClipEvidenceTracks).toHaveBeenCalledWith(
      actor,
      projectId,
      english.track.videoId,
    );
    expect(validate).not.toHaveBeenCalled();
    expect(compact.json().original).toBe("english");
    expect(ClipEvidenceTracksResponseSchema.parse(compact.json())).toEqual(
      published,
    );

    const full = await app.inject({ url });
    expect(full.statusCode).toBe(200);
    expect(full.json()).toEqual(published);
  } finally {
    validate.mockRestore();
    await app.close();
  }
});

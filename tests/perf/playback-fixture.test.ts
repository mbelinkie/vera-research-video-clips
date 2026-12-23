import { expect, it } from "vitest";
import { PublishedEnglishTranscriptSchema } from "@research-video/contracts";
import {
  fixture,
  media2,
  offsets,
  offsets2,
  playbackRoute,
  scope,
  sentinel,
  source2,
  words,
  words2,
} from "./fixtures/playback-project.ts";
import {
  DURATION_MS,
  providerMediaId,
  projectId,
  WORD_COUNT,
} from "./fixtures/large-project.ts";
import { PERF_ORIGIN } from "./measurement.ts";

it("uses the original long fixture and a distinct saved video with independently scoped evidence", () => {
  expect(words).toHaveLength(WORD_COUNT);
  expect(words2).toHaveLength(WORD_COUNT);
  expect(words[0]).not.toBe(sentinel);
  expect(words2[0]).toBe(sentinel);
  expect(offsets[1]).not.toBe(offsets2[1]);
  expect(source2.projectId).toBe(projectId);
  expect(fixture.sources[0]!.details).toMatchObject({
    durationMs: DURATION_MS,
  });
  expect(source2.details).toMatchObject({ durationMs: DURATION_MS });
  expect(source2.id).not.toBe(fixture.sources[0]!.id);
  for (const media of [providerMediaId, media2]) {
    const result = playbackRoute({
      url: PERF_ORIGIN + scope + "/transcripts/english/" + media,
      method: "GET",
    });
    expect(result.kind).toBe("json");
    if (result.kind !== "json") throw new Error("missing publication");
    const published = PublishedEnglishTranscriptSchema.parse(result.json);
    expect(published.transcript.track.videoId).toBe(media);
    expect(published.transcript.tokens[0]!.text).toBe(
      media === media2 ? sentinel : words[0],
    );
  }
  const second = playbackRoute({
    url: PERF_ORIGIN + scope + "/sources/" + source2.id + "/youtube-details",
    method: "GET",
  });
  expect(second).toMatchObject({
    kind: "json",
    json: {
      sourceId: source2.id,
      url: "https://www.youtube.com/watch?v=" + media2,
    },
  });
  expect(
    playbackRoute({
      url: "https://example.invalid" + scope + "/transcripts/english/" + media2,
      method: "GET",
    }).kind,
  ).toBe("blocked");
  expect(
    playbackRoute({ url: PERF_ORIGIN + scope + "/items", method: "POST" }).kind,
  ).toBe("blocked");
});

import {
  LibrarySourceSchema,
  PublishedEnglishTranscriptSchema,
} from "@research-video/contracts";
import {
  buildLargeProject,
  DURATION_MS,
  FIXTURE_SEED,
  projectId,
} from "./large-project.ts";
import { createRouteModel } from "./routes.ts";
import { PERF_ORIGIN, wordOffsets } from "../measurement.ts";

export const media2 = "perfsecond1";
export const title2 = "Perf second saved video";
export const sentinel = "secondsavedfixtureword";
export const scope = `/cloud-api/api/projects/${projectId}`;
const original = buildLargeProject();
// Logging requires authoritative source duration, not just a stub clock.
// Keep the original #450 fixture unchanged.
export const fixture = {
  ...original,
  sources: [
    LibrarySourceSchema.parse({
      ...original.sources[0],
      details: { durationMs: DURATION_MS },
    }),
    ...original.sources.slice(1),
  ],
};
const alternate = buildLargeProject(FIXTURE_SEED + 1, 100_000);
export const source2 = LibrarySourceSchema.parse({
  ...alternate.sources[0],
  projectId,
  details: { durationMs: DURATION_MS },
  bibliography: { title: { value: title2, state: "confirmed" } },
  sourceIdentity: {
    ...fixture.sources[0]!.sourceIdentity,
    providerMediaId: media2,
    canonicalUrl: `https://www.youtube.com/watch?v=${media2}`,
  },
});
export const published2 = PublishedEnglishTranscriptSchema.parse({
  ...alternate.published,
  transcript: {
    ...alternate.published.transcript,
    track: { ...alternate.published.transcript.track, videoId: media2 },
    segments: alternate.published.transcript.segments.map((segment, i) =>
      i === 0
        ? { ...segment, text: segment.text.replace(/^\S+/u, sentinel) }
        : segment,
    ),
    tokens: alternate.published.transcript.tokens.map((token, i) =>
      i === 0 ? { ...token, text: sentinel } : token,
    ),
  },
});
const primary = {
  ...fixture,
  sources: [fixture.sources[0]!, source2, ...fixture.sources.slice(1)],
};
const secondary = {
  ...primary,
  sources: [
    source2,
    ...primary.sources.filter((source) => source.id !== source2.id),
  ],
  published: published2,
};
const route1 = createRouteModel(primary, PERF_ORIGIN);
const route2 = createRouteModel(secondary, PERF_ORIGIN, { mediaId: media2 });
export const words = fixture.published.transcript.tokens.map(
  (token) => token.text,
);
export const words2 = published2.transcript.tokens.map((token) => token.text);
export const offsets = wordOffsets(words);
export const offsets2 = wordOffsets(words2);

export function playbackRoute(request: { url: string; method: string }) {
  const url = new URL(request.url);
  const second =
    url.pathname === scope + "/sources/" + source2.id ||
    url.pathname.startsWith(scope + "/sources/" + source2.id + "/") ||
    url.pathname === scope + "/transcripts/english/" + media2 ||
    url.pathname === scope + "/transcripts/clip-evidence/" + media2 ||
    url.pathname === scope + "/transcripts/clip-evidence-version/" + media2;
  return (second ? route2 : route1)(request);
}

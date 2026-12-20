import {
  applyAcousticAlignment,
  normalizeWebVttCaption,
} from "@research-video/transcript";

/** Generated immutable caption/checkpoint pair; never touches a provider. */
export async function captionTimingFixture(videoId: string) {
  const base = await normalizeWebVttCaption({
    contents:
      "WEBVTT\n\n00:14.000 --> 00:15.200\nWe measured canopy cover\n\n00:36.000 --> 00:37.200\nHeat island data",
    videoId,
    language: "en",
    source: "youtube-manual",
    provider: "fixture",
  });
  const aligned = await applyAcousticAlignment(base, {
    artifactId: "generated-caption-timing-fixture",
    tokens: base.tokens.map((token) => {
      const segment = base.segments.find(
        (item) => item.id === token.segmentId,
      )!;
      return {
        tokenId: token.id,
        status: "acoustic" as const,
        startMs: segment.startMs + token.ordinal * 300,
        endMs: segment.startMs + token.ordinal * 300 + 250,
      };
    }),
  });
  const successor = {
    ...aligned,
    track: { ...aligned.track, version: base.track.version + 1 },
  };
  return { base, successor };
}

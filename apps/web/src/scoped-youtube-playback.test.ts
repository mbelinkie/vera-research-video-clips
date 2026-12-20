import { describe, expect, it } from "vitest";
import type { LibrarySource } from "@research-video/contracts";
import {
  ResearchScopeError,
  ResearchRequestError,
} from "./research-library-data.ts";
import { researchReadFailure } from "./research-refresh.ts";
import {
  scopedPlayback,
  eligibleEarlyPlayback,
  hydratedCaptureAuthority,
  verifyPlaybackSource,
  currentPlaybackVideoId,
} from "./scoped-youtube-playback.ts";

const request = async () => Response.json({});
const another = async () => Response.json({});
const identity = {
  projectId: "project",
  sourceId: "source",
  videoId: "M7lc1UVf-VE",
  canonicalUrl: "https://www.youtube.com/watch?v=M7lc1UVf-VE",
};
const seed = { request, identity };
const row = {
  id: identity.sourceId,
  projectId: identity.projectId,
  kind: "youtube",
  providerMediaId: identity.videoId,
} as LibrarySource;
describe("scoped admission seed", () => {
  it("requires the exact request, project, selected source and canonical video", () => {
    expect(scopedPlayback(seed, request, "project", "source", true)).toBe(
      identity,
    );
    expect(
      scopedPlayback(seed, another, "project", "source", true),
    ).toBeUndefined();
    expect(
      scopedPlayback(seed, request, "other", "source", true),
    ).toBeUndefined();
    expect(
      scopedPlayback(seed, request, "project", "other", true),
    ).toBeUndefined();
    expect(
      scopedPlayback(seed, request, "project", undefined, true),
    ).toBeUndefined();
    expect(
      scopedPlayback(seed, request, "project", "source", false),
    ).toBeUndefined();
    expect(
      scopedPlayback(
        { request, identity: { ...identity, videoId: "dQw4w9WgXcQ" } },
        request,
        "project",
        "source",
        true,
      ),
    ).toBeUndefined();
  });
  it("rejects malformed canonical playback seeds", () => {
    expect(
      scopedPlayback(
        {
          request,
          identity: { ...identity, canonicalUrl: "https://example.invalid/" },
        },
        request,
        "project",
        "source",
        true,
      ),
    ).toBeUndefined();
  });
  it("verifies hydrated source identity and refuses conflicting rows", () => {
    expect(verifyPlaybackSource(row, identity)).toBe(row);
    for (const change of [
      { id: "wrong" },
      { projectId: "wrong" },
      { kind: "web_page" },
      { providerMediaId: "dQw4w9WgXcQ" },
      {
        sourceIdentity: {
          provider: "youtube",
          providerMediaId: identity.videoId,
          canonicalUrl: "https://www.youtube.com/watch?v=dQw4w9WgXcQ",
        },
      },
    ])
      expect(() =>
        verifyPlaybackSource({ ...row, ...change } as LibrarySource, identity),
      ).toThrow(ResearchScopeError);
  });
  it("permits transient read failure but refuses protected playback on scope or access refusal", () => {
    const previous = { data: row, loaded: true };
    for (const status of [401, 403, 404]) {
      const failure = researchReadFailure(
        previous,
        new ResearchRequestError(status, "refused"),
      );
      expect(failure.data).toBeUndefined();
      expect(
        currentPlaybackVideoId(
          true,
          failure.refused,
          identity.videoId,
          undefined,
        ),
      ).toBeUndefined();
    }
    const failure = researchReadFailure(
      previous,
      new ResearchRequestError(503, "unavailable"),
    );
    expect(failure.data).toBe(row);
    expect(
      currentPlaybackVideoId(
        true,
        failure.refused,
        identity.videoId,
        undefined,
      ),
    ).toBe(identity.videoId);
  });
});

it("never revives a revoked seed or exposes playback during a source or details refusal", () => {
  expect(eligibleEarlyPlayback(identity, false, false, undefined)).toBe(
    identity,
  );
  expect(
    eligibleEarlyPlayback(identity, true, false, undefined),
  ).toBeUndefined();
  expect(
    eligibleEarlyPlayback(identity, false, true, undefined),
  ).toBeUndefined();
  expect(
    eligibleEarlyPlayback(identity, false, false, "Forbidden"),
  ).toBeUndefined();
  expect(
    eligibleEarlyPlayback(undefined, false, false, undefined),
  ).toBeUndefined();
});

it("requires hydrated details and write authority before capture", () => {
  expect(hydratedCaptureAuthority(true, true)).toBe(true);
  expect(hydratedCaptureAuthority(false, true)).toBe(false);
  expect(hydratedCaptureAuthority(true, false)).toBe(false);
  expect(hydratedCaptureAuthority(false, false)).toBe(false);
});

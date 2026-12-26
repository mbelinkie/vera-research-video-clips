import { expect, test, vi } from "vitest";
import {
  releaseMenuActions,
  releaseDay,
  releaseDateLabel,
  releaseLinkLike,
  findReleaseVideo,
  sendRelease,
} from "./project-release.ts";
import type { ProjectRelease } from "@research-video/contracts";
const release: ProjectRelease = {
  markId: "00000000-0000-4000-8000-000000000003",
  markedBy: "producer",
  revision: 2,
  markedAt: "2026-12-25T23:59:00Z",
  video: {
    videoId: "abcdefghijk",
    title: "Film",
    publishedAt: "2026-12-01T00:01:00Z",
    metadataFetchedAt: "2026-12-25T23:59:00Z",
  },
};
test("role-based menu and video removal date", () => {
  expect(releaseMenuActions("owner", undefined)).toEqual([
    "mark",
    "archive",
    "delete",
  ]);
  expect(releaseMenuActions("administrator", release)).toEqual([
    "open-video",
    "change-video",
    "undo",
    "archive",
  ]);
  for (const role of ["editor", "researcher", "viewer"] as const) {
    expect(releaseMenuActions(role, undefined)).toEqual([]);
    expect(releaseMenuActions(role, release)).toEqual(["open-video"]);
  }
  const { video: _, ...withoutVideo } = release;
  expect(releaseMenuActions("owner", withoutVideo)).toEqual([
    "add-video",
    "undo",
    "archive",
    "delete",
  ]);
  expect(releaseMenuActions("owner", release, true)).toEqual([
    "open-video",
    "delete",
  ]);
  expect(releaseDay(release)).toBe("2026-12-01");
  expect(releaseDateLabel(releaseDay(withoutVideo))).toBe("December 25, 2026");
});
test("explicit link uses lookup and never search budget, including refused domains", async () => {
  const request = vi.fn(async () => ({ video: release.video }));
  expect(releaseLinkLike("https://not-youtube.test/a")).toBe(true);
  expect(releaseLinkLike("documentary film")).toBe(false);
  expect(
    (await findReleaseVideo(request, "p", "https://youtu.be/abcdefghijk"))
      .videos,
  ).toEqual([release.video]);
  expect(request).toHaveBeenCalledExactlyOnceWith(
    "/api/projects/p/release/lookup",
    expect.objectContaining({
      method: "POST",
      body: JSON.stringify({ link: "https://youtu.be/abcdefghijk" }),
    }),
  );
});
test("mismatched receipt cannot confirm a release", async () => {
  const request = vi.fn(async () => ({
    projectId: "00000000-0000-4000-8000-000000000002",
    revision: 2,
    markId: "00000000-0000-4000-8000-000000000003",
  }));
  await expect(
    sendRelease(request, "00000000-0000-4000-8000-000000000001", {
      command: "mark",
      expectedRevision: 0,
      idempotencyKey: "k",
      videoId: null,
    }),
  ).rejects.toThrow("The answer was about another project.");
  expect(request).toHaveBeenCalledTimes(1);
});

import { expect, test, vi } from "vitest";
import {
  administratorOwnerNote,
  releaseMenuActions,
  releaseDate,
  dayMarked,
  findReleaseVideo,
  sendRelease,
} from "./project-release.ts";
import type { ProjectRelease } from "@research-video/contracts";
const release: ProjectRelease = {
  markId: "00000000-0000-4000-8000-000000000003",
  markedBy: "producer",
  revision: 2,
  markedAt: "2026-12-25T09:00:00Z",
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
  // YouTube's date is the same everywhere; the marking day is this person's.
  expect(releaseDate(release)).toBe("December 1, 2026");
  expect(releaseDate(withoutVideo)).toBe(dayMarked(withoutVideo.markedAt));
});
test("names the real owner in an Administrator’s project menu, without claiming ownership", () => {
  for (const membershipRole of [null, "viewer", "administrator"] as const)
    expect(
      administratorOwnerNote({
        administratorAccess: { membershipRole },
        ownerDisplayName: "Mira Chen",
      }),
    ).toBe(
      "Mira Chen owns this project. You have these options as VERA’s administrator.",
    );
  expect(
    administratorOwnerNote({
      administratorAccess: { membershipRole: "owner" },
      ownerDisplayName: "Mira Chen",
    }),
  ).toBeUndefined();
  expect(
    administratorOwnerNote({ ownerDisplayName: "Mira Chen" }),
  ).toBeUndefined();
});
test("a project marked in the evening was marked that day, not UTC's next", () => {
  const zone = process.env.TZ;
  process.env.TZ = "America/New_York";
  try {
    expect(dayMarked("2026-12-26T01:30:00Z")).toBe("December 25, 2026");
  } finally {
    if (zone === undefined) delete process.env.TZ;
    else process.env.TZ = zone;
  }
});
test("a used-up daily allowance is not reported as YouTube being down", async () => {
  const answer = (state: string) => async () => ({
    outcomes: [
      { provider: "youtube", state, candidates: [], explanation: "No." },
    ],
  });
  const find = async (state: string) =>
    (await findReleaseVideo(answer(state), "p", "harbor lights")).failed;
  expect(await find("quota-limited")).toBe("limit");
  expect(await find("unavailable")).toBe("down");
  expect(await find("failed")).toBe("down");
});
test("explicit link uses lookup and never search budget, including refused domains", async () => {
  const request = vi.fn(async () => ({ video: release.video }));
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
  // hosted-main adds the content type. A second one makes the server refuse it.
  expect(request.mock.calls[0]).not.toHaveProperty("1.headers");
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

test("an eleven-letter word or a dotted title is searched, not looked up as a video", async () => {
  const request = vi.fn(async (_path: string) => ({
    outcomes: [{ provider: "youtube", state: "success", candidates: [] }],
  }));
  for (const words of ["immigration", "Oppenheimer", "Dr.No", "Re:Zero"]) {
    await findReleaseVideo(request, "p", words);
    expect(request.mock.lastCall![0], words).toMatch(/\/release\/search$/);
  }
});

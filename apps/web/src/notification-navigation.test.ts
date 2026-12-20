import { describe, expect, it, vi } from "vitest";

import type { DesktopNotificationNavigationTarget } from "@research-video/contracts";

import {
  resolveNotificationNavigation,
  readNotificationClip,
  readLocalExportNotification,
} from "./notification-navigation.ts";

const projectId = "019fbb95-cd76-7920-93fa-e23ba755eb01";
const batchId = "019fbb95-cd76-7920-93fa-e23ba755eb02";
const videoId = "019fbb95-cd76-7920-93fa-e23ba755eb03";
const clipId = "019fbb95-cd76-7920-93fa-e23ba755eb04";
const requestId = "019fbb95-cd76-7920-93fa-e23ba755eb05";
const commentId = "019fbb95-cd76-7920-93fa-e23ba755eb06";

describe("desktop notification renderer navigation", () => {
  it("routes every supported target to its bounded destination", () => {
    const authorized = new Set([projectId]);
    const targets: Array<
      [DesktopNotificationNavigationTarget, "videos" | "clips"]
    > = [
      [{ kind: "transcription", projectId, batchId }, "videos"],
      [{ kind: "transcription", projectId, batchId, videoId }, "videos"],
      [{ kind: "logged_export", projectId, clipId, requestId }, "clips"],
      [
        { kind: "mention", projectId, clipId, commentId, sourceTimeMs: 42 },
        "clips",
      ],
    ];
    for (const [target, destination] of targets) {
      expect(resolveNotificationNavigation(target, authorized)).toEqual({
        state: "ready",
        destination,
        projectId,
      });
    }
  });

  it("keeps a projectless export independent of every authorized project", () => {
    for (const ids of [[], [projectId], [projectId, videoId]]) {
      expect(
        resolveNotificationNavigation(
          { kind: "local_export", requestId },
          new Set(ids),
        ),
      ).toEqual({ state: "local_status", requestId });
    }
  });

  it("falls back without navigating or authorizing a removed project", () => {
    expect(
      resolveNotificationNavigation(
        { kind: "mention", projectId, clipId, commentId },
        new Set(),
      ),
    ).toEqual({ state: "project_unavailable" });
  });
});

const time = "2026-12-20T07:00:00.000Z";
const clip = {
  id: clipId,
  projectId,
  sourceId: videoId,
  kind: "clip",
  version: 1,
  content: { startMs: 0, endMs: 1000, text: "Fixture" },
  notes: "",
  topics: [],
  createdBy: videoId,
  createdAt: time,
  updatedAt: time,
};
const comment = {
  id: commentId,
  projectId,
  clipId,
  status: "active",
  body: "Fixture comment",
  author: { id: videoId, handle: "fixture", displayName: "Fixture" },
  version: 1,
  createdAt: time,
  updatedAt: time,
  sourceTimeMs: 42,
};
const mention = {
  kind: "mention",
  projectId,
  clipId,
  commentId,
  sourceTimeMs: 42,
} as const;
const logged = { kind: "logged_export", projectId, clipId, requestId } as const;
const reply = (value: unknown, status = 200) =>
  new Response(JSON.stringify(value), { status });

describe("exact rebuilt Library notification", () => {
  it("reads the exact item and mentioned comment, without writes", async () => {
    const request = vi.fn(async (path: string) =>
      reply(path.includes("/comments/") ? comment : clip),
    );
    expect(
      await readNotificationClip(
        request,
        projectId,
        mention,
        new AbortController().signal,
      ),
    ).toEqual({ item: clip, comment });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      `/api/projects/${projectId}/items/${clipId}`,
      `/api/projects/${projectId}/clips/${clipId}/comments/${commentId}`,
    ]);
  });
  it("opens only the exact logged clip, without claiming export request status", async () => {
    const request = vi.fn(async () => reply(clip));
    expect(
      await readNotificationClip(
        request,
        projectId,
        logged,
        new AbortController().signal,
      ),
    ).toEqual({ item: clip });
    expect(request).toHaveBeenCalledOnce();
  });
  it.each([
    { ...clip, id: videoId },
    { ...clip, projectId: videoId },
  ])("refuses unrelated item %#", async (item) => {
    await expect(
      readNotificationClip(
        async () => reply(item),
        projectId,
        logged,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });
  it.each([
    { ...comment, id: videoId },
    { ...comment, projectId: videoId },
    { ...comment, clipId: videoId },
    { ...comment, sourceTimeMs: 43 },
  ])("refuses unrelated or stale comment %#", async (record) => {
    await expect(
      readNotificationClip(
        async (path) => reply(path.includes("/comments/") ? record : clip),
        projectId,
        mention,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
  });
  it("refuses a schema-valid deleted comment even with the exact scope and time", async () => {
    const { body: _body, ...rest } = comment;
    const deleted = {
      ...rest,
      status: "deleted",
      deletionKind: "author",
      deletedBy: comment.author,
      deletedAt: time,
    };
    await expect(
      readNotificationClip(
        async (path) => reply(path.includes("/comments/") ? deleted : clip),
        projectId,
        mention,
        new AbortController().signal,
      ),
    ).rejects.toThrow("no longer available");
  });
  it("refuses a different project before any read", async () => {
    const request = vi.fn(async () => reply(clip));
    await expect(
      readNotificationClip(
        request,
        videoId,
        logged,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  });
  it("refuses denied and canceled reads, even if the transport ignores cancellation", async () => {
    await expect(
      readNotificationClip(
        async () => reply({}, 403),
        projectId,
        logged,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    const controller = new AbortController();
    await expect(
      readNotificationClip(
        async () => {
          controller.abort();
          return reply(clip);
        },
        projectId,
        logged,
        controller.signal,
      ),
    ).rejects.toThrow();
  });
});

describe("account-scoped local export notification", () => {
  const event = {
    id: commentId,
    kind: "local_export_terminal",
    status: "completed",
    createdAt: time,
    navigation: { kind: "local_export", requestId },
  };
  const page = (events: unknown[], nextCursor?: string) => ({
    events,
    fetchedAt: time,
    ...(nextCursor ? { nextCursor } : {}),
  });
  it("reads only the matching receipt through the local account-scoped feed", async () => {
    const request = vi.fn(
      async (path: string, _init?: RequestInit, target?: string) => {
        expect(target).toBe("local");
        return reply(
          path.includes("cursor=")
            ? page([event])
            : page(
                [
                  {
                    ...event,
                    navigation: { ...event.navigation, requestId: videoId },
                  },
                ],
                "abcdefghijk",
              ),
        );
      },
    );
    expect(
      await readLocalExportNotification(
        request,
        requestId,
        new AbortController().signal,
      ),
    ).toEqual({ status: "completed", createdAt: time });
    expect(request.mock.calls.map(([path]) => path)).toEqual([
      "/api/notifications?limit=50",
      "/api/notifications?limit=50&cursor=abcdefghijk",
    ]);
  });
  it("bounds pagination, rejects a malformed cursor, and never follows a repeat", async () => {
    let count = 0;
    const request = vi.fn(async () => reply(page([], `cursor0000${++count}`)));
    await expect(
      readLocalExportNotification(
        request,
        requestId,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(request).toHaveBeenCalledTimes(10);
    for (const [cursor, calls] of [
      ["!", 1],
      ["abcdefghijk", 2],
    ] as const) {
      const invalid = vi.fn(async () => reply(page([], cursor)));
      await expect(
        readLocalExportNotification(
          invalid,
          requestId,
          new AbortController().signal,
        ),
      ).rejects.toThrow();
      expect(invalid).toHaveBeenCalledTimes(calls);
    }
  });
  it("refuses missing, denied, repeated-cursor and canceled receipts", async () => {
    for (const request of [
      async () => reply(page([])),
      async () => reply({}, 401),
      async () => reply(page([], "abcdefghijk")),
    ])
      await expect(
        readLocalExportNotification(
          request,
          requestId,
          new AbortController().signal,
        ),
      ).rejects.toThrow();
    const controller = new AbortController();
    await expect(
      readLocalExportNotification(
        async () => {
          controller.abort();
          return reply(page([event]));
        },
        requestId,
        controller.signal,
      ),
    ).rejects.toThrow();
  });
});

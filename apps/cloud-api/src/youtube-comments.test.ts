import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { asCloudDatabase } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import type { YouTubeComment } from "@research-video/contracts";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { inviteAndAcceptFixtureMember } from "../../../tests/fixtures/project-membership.ts";
import {
  freshComments,
  YouTubeComments,
  youtubeCommentReader,
} from "./youtube-comments.ts";
import { searchQuotaDay } from "./youtube-search-budget.ts";

const A = "M7lc1UVf-VE";
const B = "dQw4w9WgXcQ";
const instant = new Date("2026-12-25T12:00:00.000Z");
const comment = (
  id: string,
  minutesAgo: number,
  now = instant,
): YouTubeComment => ({
  id,
  author: "مريم 😊",
  text: "<script>not markup</script> שלום",
  publishedAt: new Date(now.getTime() - minutesAgo * 60000).toISOString(),
});

describe("YouTube comment reader and freshness", () => {
  it("keeps only top-level, distinct, newest-first comments strictly under one hour old", async () => {
    const snippet = (entry: YouTubeComment) => ({
      id: entry.id,
      snippet: {
        authorDisplayName: entry.author,
        textDisplay: entry.text,
        publishedAt: entry.publishedAt,
      },
    });
    const fetcher = vi.fn<typeof fetch>(async () =>
      Response.json({
        items: [
          { snippet: { topLevelComment: snippet(comment("old", 61)) } },
          {
            snippet: { topLevelComment: snippet(comment("59", 59)) },
            replies: { comments: [snippet(comment("reply", 1))] },
          },
          { snippet: { topLevelComment: snippet(comment("new", 2)) } },
          { snippet: { topLevelComment: snippet(comment("new", 2)) } },
          { snippet: { topLevelComment: snippet(comment("future", -1)) } },
          { snippet: { topLevelComment: snippet(comment("boundary", 60)) } },
        ],
      }),
    );
    const page = await youtubeCommentReader("synthetic-key", fetcher)(A);
    const url = new URL(String(fetcher.mock.calls[0]?.[0]));
    expect(url.pathname).toBe("/youtube/v3/commentThreads");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      key: "synthetic-key",
      videoId: A,
      part: "snippet",
      order: "time",
      maxResults: "100",
      textFormat: "plainText",
    });
    expect(freshComments(page.comments, instant)).toEqual([
      comment("new", 2),
      comment("59", 59),
    ]);
    expect(freshComments([comment("old", 61)], instant)).toEqual([]);
  });

  it("distinguishes daily allowance from comments off, private or removed", async () => {
    for (const reason of [
      "commentsDisabled",
      "forbidden",
      "videoNotFound",
      "quotaExceeded",
      "dailyLimitExceeded",
    ]) {
      const reader = youtubeCommentReader("synthetic-key", async () =>
        Response.json({ error: { errors: [{ reason }] } }, { status: 403 }),
      );
      expect(await reader(A)).toEqual({
        comments: [],
        exhausted:
          reason === "quotaExceeded" || reason === "dailyLimitExceeded",
      });
    }
  });
});

let database:
  Awaited<ReturnType<typeof createMigratedCloudTestDatabase>> | undefined;
afterEach(async () => {
  await database?.close();
  database = undefined;
});

async function fixture() {
  database = await createMigratedCloudTestDatabase();
  const db = asCloudDatabase(database);
  let now = instant;
  const clock = () => now;
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    clock,
  );
  const person = async (name: string) => {
    const actor = { userId: randomUUID(), externalSubject: "comments:" + name };
    await catalog.registerUser(actor, name);
    return actor;
  };
  const owner = await person("Owner");
  const other = await person("Other");
  const outsider = await person("Outsider");
  const project = async (
    actor: typeof owner,
    name: string,
    videoId: string,
  ) => {
    const p = await catalog.createProject(actor, { name });
    await catalog.changeProjectRelease(
      actor,
      p.id,
      {
        command: "mark",
        expectedRevision: 0,
        idempotencyKey: randomUUID(),
        videoId,
      },
      {
        videoId,
        title: name,
        publishedAt: instant.toISOString(),
        metadataFetchedAt: instant.toISOString(),
      },
    );
    return p;
  };
  return {
    db,
    catalog,
    owner,
    other,
    outsider,
    project,
    clock,
    advance(minutes: number) {
      now = new Date(now.getTime() + minutes * 60000);
    },
  };
}

describe("durable comment polling and delivery", () => {
  it("coalesces shared videos, chooses newest across memberships, counts only its video and claims once across tabs", async () => {
    const f = await fixture();
    await f.project(f.owner, "Older", A);
    await f.project(f.owner, "Newest", B);
    await f.project(f.other, "Same video", B);
    const reader = vi.fn(async (id: string) => ({
      comments:
        id === A
          ? [comment("59", 59), comment("61", 61)]
          : [
              comment("new", 1),
              ...Array.from({ length: 8 }, (_, i) =>
                comment("more" + i, i + 2),
              ),
            ],
    }));
    const service = new YouTubeComments(f.db, reader, f.clock);
    await service.sweep();
    await service.sweep();
    expect(reader.mock.calls.map(([id]) => id).sort()).toEqual([A, B].sort());
    expect(await service.claim(f.outsider.userId)).toBeNull();
    const claims = await Promise.all([
      service.claim(f.owner.userId),
      service.claim(f.owner.userId),
    ]);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(claims.find(Boolean)).toMatchObject({
      videoId: B,
      comment: { id: "new" },
      more: 8,
      showGuidance: true,
    });
    expect(claims.find(Boolean)?.faces).toHaveLength(3);
    const reservation = claims.find(Boolean)!;
    expect(await service.present(f.owner.userId, randomUUID())).toBeNull();
    expect(
      await service.present(f.outsider.userId, reservation.reservationId),
    ).toBeNull();
    const presentations = await Promise.all([
      service.present(f.owner.userId, reservation.reservationId),
      service.present(f.owner.userId, reservation.reservationId),
    ]);
    expect(presentations.filter(Boolean)).toHaveLength(1);
    expect(presentations.find(Boolean)).toMatchObject({
      comment: { id: "new" },
      more: 8,
    });
    expect(await service.claimGuidance(f.owner.userId)).toBe(true);
    expect(await service.claimGuidance(f.owner.userId)).toBe(false);
    expect(await service.claim(f.owner.userId)).toBeNull();
    expect(await service.claim(f.other.userId)).toMatchObject({
      videoId: B,
      comment: { id: "new" },
      more: 8,
    });
    f.advance(61);
    expect(await service.claim(f.owner.userId)).toBeNull();
    await service.sweep();
    expect(await service.claim(f.owner.userId)).toBeNull();
  });

  it("says 99+ more when a busy hour runs past the one page YouTube is asked for", async () => {
    const f = await fixture();
    await f.project(f.owner, "Busy", A);
    await f.project(f.other, "Busy too", A);
    // 100 threads a minute or more old; the oldest on the page is 50 minutes.
    const page = (count: number, oldest: number, nextPageToken?: string) =>
      youtubeCommentReader("synthetic-key", async () =>
        Response.json({
          ...(nextPageToken && { nextPageToken }),
          items: Array.from({ length: count }, (_, i) => {
            const entry = comment(
              "busy" + i,
              i === count - 1 ? oldest : 1 + i / 10,
              f.clock(),
            );
            return {
              snippet: {
                topLevelComment: {
                  id: entry.id,
                  snippet: {
                    authorDisplayName: entry.author,
                    textDisplay: entry.text,
                    publishedAt: entry.publishedAt,
                  },
                },
              },
            };
          }),
        }),
      );
    const busy = new YouTubeComments(f.db, page(100, 50, "next"), f.clock);
    await busy.sweep();
    const card = (await busy.claim(f.owner.userId))!;
    expect(card.more).toBe(100);
    expect(card.faces).toHaveLength(3);
    expect(
      await busy.present(f.owner.userId, card.reservationId),
    ).toMatchObject({ comment: { id: "busy0" }, more: 100 });
    // The oldest on the page ages out, so nothing unread is under an hour old.
    f.advance(11);
    expect((await busy.claim(f.other.userId))?.more).toBe(98);

    // A quieter hour is counted exactly, though YouTube has older comments.
    f.advance(61);
    const quiet = new YouTubeComments(f.db, page(100, 61, "next"), f.clock);
    await quiet.sweep();
    expect((await quiet.claim(f.owner.userId))?.more).toBe(98);
    // One full page with nothing after it is exact too.
    f.advance(61);
    const full = new YouTubeComments(f.db, page(100, 50), f.clock);
    await full.sweep();
    expect((await full.claim(f.other.userId))?.more).toBe(99);
  });

  it("switches are account-local, archive continues, undo and delete stop, even if a snapshot is cached", async () => {
    const f = await fixture();
    const first = await f.project(f.owner, "First", A);
    const second = await f.project(f.other, "Second", A);
    const service = new YouTubeComments(
      f.db,
      async () => ({
        comments: [comment("recent", 59), comment("too-old", 61)],
      }),
      f.clock,
    );
    await service.sweep();
    expect(await service.preference(f.owner.userId)).toEqual({ enabled: true });
    await service.setPreference(f.owner.userId, false);
    expect(await service.claim(f.owner.userId)).toBeNull();
    expect(await service.preference(f.other.userId)).toEqual({ enabled: true });
    await f.catalog.changeProjectState(f.owner, first.id, "archive", {
      expectedVersion: first.version,
      idempotencyKey: randomUUID(),
    });
    await service.setPreference(f.owner.userId, true);
    const archivedClaim = await service.claim(f.owner.userId);
    expect(archivedClaim).toMatchObject({ comment: { id: "recent" }, more: 0 });
    expect(
      await service.present(f.owner.userId, archivedClaim!.reservationId),
    ).toMatchObject({ comment: { id: "recent" } });
    const undoClaim = await service.claim(f.other.userId);
    expect(undoClaim).not.toBeNull();
    await f.catalog.changeProjectRelease(f.other, second.id, {
      command: "undo",
      expectedRevision: 1,
      idempotencyKey: randomUUID(),
    });
    expect(
      await service.present(f.other.userId, undoClaim!.reservationId),
    ).toBeNull();
    expect(await service.claim(f.other.userId)).toBeNull();
    const third = await f.project(f.other, "Third", A);
    const deleteClaim = await service.claim(f.other.userId);
    expect(deleteClaim).not.toBeNull();
    await f.catalog.changeProjectState(f.other, third.id, "delete", {
      expectedVersion: third.version,
      idempotencyKey: randomUUID(),
    });
    expect(
      await service.present(f.other.userId, deleteClaim!.reservationId),
    ).toBeNull();
    expect(await service.claim(f.other.userId)).toBeNull();
  });

  it("does not count waiting time against the per-person display cooldown; expires and revokes reservations", async () => {
    const f = await fixture();
    await f.project(f.owner, "First", A);
    const service = new YouTubeComments(
      f.db,
      async () => ({
        comments: [
          comment("now-" + f.clock().getTime(), 1, f.clock()),
          comment("older-" + f.clock().getTime(), 45, f.clock()),
        ],
      }),
      f.clock,
    );
    await service.sweep();
    const reservation = await service.claim(f.owner.userId);
    expect(reservation?.more).toBe(1);
    f.advance(30);
    expect(await service.claim(f.owner.userId)).toBeNull();
    expect(
      await service.present(f.owner.userId, reservation!.reservationId),
    ).toMatchObject({ more: 0 });
    f.advance(31);
    await service.sweep();
    expect(await service.claim(f.owner.userId)).toBeNull();
    f.advance(29);
    const next = await service.claim(f.owner.userId);
    expect(next).not.toBeNull();
    await service.setPreference(f.owner.userId, false);
    expect(
      await service.present(f.owner.userId, next!.reservationId),
    ).toBeNull();
    await service.setPreference(f.owner.userId, true);
    const late = await service.claim(f.owner.userId);
    expect(late).not.toBeNull();
    f.advance(30);
    expect(
      await service.present(f.owner.userId, late!.reservationId),
    ).toBeNull();
  });

  it("revokes a waiting reservation when real membership is removed", async () => {
    const f = await fixture();
    const project = await f.project(f.owner, "First", A);
    await inviteAndAcceptFixtureMember(
      f.catalog,
      f.owner,
      project.id,
      f.other.userId,
      "viewer",
    );
    const service = new YouTubeComments(
      f.db,
      async () => ({
        comments: [comment("recent", 1)],
      }),
      f.clock,
    );
    await service.sweep();
    const reservation = await service.claim(f.other.userId);
    expect(reservation?.comment.id).toBe("recent");
    const membership = (await f.catalog.listMembers(f.owner, project.id)).find(
      (member) => member.userId === f.other.userId,
    )!;
    await f.catalog.removeMember(
      f.owner,
      project.id,
      f.other.userId,
      membership.version,
    );
    expect(
      await service.present(f.other.userId, reservation!.reservationId),
    ).toBeNull();
    expect(await service.claim(f.other.userId)).toBeNull();
    expect(await service.claim(f.owner.userId)).not.toBeNull();
  });

  it("binds every HTTP operation to the authenticated registered account", async () => {
    const { authenticateDevBearer, createCloudApi } = await import("./app.ts");
    const f = await fixture();
    await f.project(f.owner, "First", A);
    const service = new YouTubeComments(
      f.db,
      async () => ({
        comments: [comment("recent", 1)],
      }),
      f.clock,
    );
    await service.sweep();
    const app = createCloudApi({
      catalog: f.catalog,
      authenticate: authenticateDevBearer,
      youtubeComments: service,
    });
    const endpoint = "/api/session/youtube-comments";
    const headers = (actor: typeof f.owner) => ({
      authorization: `Bearer ${actor.userId}|${actor.externalSubject}`,
    });
    try {
      for (const [method, url, payload] of [
        ["GET", endpoint, undefined],
        ["PATCH", endpoint, { enabled: false }],
        ["POST", endpoint + "/claim", {}],
        ["POST", endpoint + "/present", { reservationId: randomUUID() }],
        ["POST", endpoint + "/guidance", {}],
      ] as const) {
        expect(
          (
            await app.inject({
              method,
              url,
              ...(payload === undefined ? {} : { payload }),
            })
          ).statusCode,
        ).toBe(401);
      }
      const owner = await app.inject({
        method: "POST",
        url: endpoint + "/claim",
        headers: headers(f.owner),
        payload: {},
      });
      expect(owner.statusCode).toBe(200);
      expect(owner.headers["cache-control"]).toBe("no-store");
      const reservationId = owner.json().card.reservationId;
      const foreign = await app.inject({
        method: "POST",
        url: endpoint + "/present",
        headers: headers(f.outsider),
        payload: { reservationId },
      });
      expect(foreign.json()).toEqual({ card: null });
      const forged = await app.inject({
        method: "PATCH",
        url: endpoint,
        headers: headers(f.outsider),
        payload: { enabled: false, userId: f.owner.userId },
      });
      expect(forged.statusCode).toBe(400);
      const own = await app.inject({
        method: "PATCH",
        url: endpoint,
        headers: headers(f.outsider),
        payload: { enabled: false },
      });
      expect(own.json()).toEqual({ enabled: false });
      expect(await service.preference(f.owner.userId)).toEqual({
        enabled: true,
      });
      const present = await app.inject({
        method: "POST",
        url: endpoint + "/present",
        headers: headers(f.owner),
        payload: { reservationId },
      });
      expect(present.json().card.comment.id).toBe("recent");
    } finally {
      await app.close();
    }
  });

  it("is silent on upstream failure, quota exhaustion and expiry; no-key sweeps still purge", async () => {
    const f = await fixture();
    await f.project(f.owner, "First", A);
    await f.project(f.owner, "Second", B);
    const reader = vi.fn(async () => ({ comments: [], exhausted: true }));
    const service = new YouTubeComments(f.db, reader, f.clock);
    await service.sweep();
    await service.sweep();
    expect(reader).toHaveBeenCalledTimes(1);
    expect(await service.claim(f.owner.userId)).toBeNull();
    const { rows } = await f.db.query(
      "SELECT used,exhausted FROM youtube_comment_daily_budget WHERE quota_day=$1",
      [searchQuotaDay(instant)],
    );
    expect(rows).toEqual([{ used: 1, exhausted: true }]);
    f.advance(61);
    await new YouTubeComments(f.db, undefined, f.clock).sweep();
    expect(
      (await f.db.query("SELECT * FROM youtube_comment_checks")).rows,
    ).toEqual([]);
    await f.db.query(
      "UPDATE youtube_comment_daily_budget SET exhausted=false,used=10000",
    );
    await service.sweep();
    expect(reader).toHaveBeenCalledTimes(1);
    await f.db.query("UPDATE youtube_comment_daily_budget SET used=0");
    const failing = new YouTubeComments(
      f.db,
      async () => {
        throw new Error("offline");
      },
      f.clock,
    );
    await failing.sweep();
    expect(await failing.claim(f.owner.userId)).toBeNull();
  });
});

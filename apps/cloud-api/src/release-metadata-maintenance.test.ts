import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { SharedProjectCatalog } from "@research-video/catalog";
import { asCloudDatabase } from "@research-video/db-cloud";
import { MemoryTranscriptObjectStore } from "@research-video/storage";
import { createMigratedCloudTestDatabase } from "../../../tests/fixtures/migrated-cloud-database.ts";
import { ReleaseMetadataMaintenance } from "./release-metadata-maintenance.ts";

let database:
  Awaited<ReturnType<typeof createMigratedCloudTestDatabase>> | undefined;
afterEach(async () => {
  await database?.close();
  database = undefined;
});

it("refreshes coalesced active and archived links, retains on outage, clears missing and purges current and undo metadata even without a key", async () => {
  database = await createMigratedCloudTestDatabase();
  const db = asCloudDatabase(database);
  let now = new Date("2026-11-01T12:00:00Z");
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    () => now,
  );
  const owner = {
    userId: randomUUID(),
    externalSubject: "fixture:maintenance",
  };
  await catalog.registerUser(owner, "Owner");
  const old = {
    videoId: "M7lc1UVf-VE",
    title: "Old title",
    publishedAt: "2026-10-01T00:00:00.000Z",
    metadataFetchedAt: now.toISOString(),
  };
  const project = async (name: string) => {
    const p = await catalog.createProject(owner, { name });
    await catalog.changeProjectRelease(
      owner,
      p.id,
      {
        command: "mark",
        expectedRevision: 0,
        idempotencyKey: randomUUID(),
        videoId: old.videoId,
      },
      old,
    );
    return p;
  };
  const a = await project("Active");
  const b = await project("Archived");
  const undo = await project("Undo");
  await catalog.changeProjectState(owner, b.id, "archive", {
    expectedVersion: b.version,
    idempotencyKey: randomUUID(),
  });
  await catalog.changeProjectRelease(owner, undo.id, {
    command: "undo",
    expectedRevision: 1,
    idempotencyKey: "undo",
  });
  now = new Date("2026-11-26T12:00:00Z");
  const fresh = {
    ...old,
    title: "Refreshed title",
    publishedAt: "2026-10-02T00:00:00.000Z",
    metadataFetchedAt: now.toISOString(),
  };
  const resolveMany = vi.fn(
    async (_ids: readonly string[]) => new Map([[old.videoId, fresh]]),
  );
  const maintenance = new ReleaseMetadataMaintenance(
    db,
    { resolveMany },
    () => now,
  );
  resolveMany.mockRejectedValueOnce(new Error("offline"));
  await expect(maintenance.sweep()).rejects.toThrow("offline");
  expect((await catalog.getProjectSummary(owner, a.id)).release?.video).toEqual(
    old,
  );
  await maintenance.sweep();
  expect(resolveMany).toHaveBeenLastCalledWith([old.videoId]);
  for (const p of [a, b]) {
    const summary = await catalog.getProjectSummary(owner, p.id);
    expect(summary.release?.video).toEqual(fresh);
    expect(summary.releaseRevision).toBe(1);
    expect(summary.release?.markedAt).toBe(old.metadataFetchedAt);
  }
  now = new Date("2026-12-01T12:00:00Z");
  await new ReleaseMetadataMaintenance(db, undefined, () => now).sweep();
  const tombstone = await db.query(
    "SELECT undo_video_id, undo_metadata_fetched_at FROM project_releases WHERE project_id=$1",
    [undo.id],
  );
  expect(tombstone.rows[0]).toMatchObject({
    undo_video_id: null,
    undo_metadata_fetched_at: null,
  });
  now = new Date("2026-12-21T12:00:00Z");
  resolveMany.mockResolvedValueOnce(new Map());
  await maintenance.sweep();
  for (const p of [a, b])
    expect(
      (await catalog.getProjectSummary(owner, p.id)).release?.video,
    ).toBeUndefined();
  // No key at exact deadline: actual stored metadata is physically cleared.
  now = new Date("2026-12-22T12:00:00Z");
  const c = await catalog.createProject(owner, { name: "Expiry" });
  await catalog.changeProjectRelease(
    owner,
    c.id,
    {
      command: "mark",
      expectedRevision: 0,
      idempotencyKey: randomUUID(),
      videoId: old.videoId,
    },
    { ...old, metadataFetchedAt: now.toISOString() },
  );
  now = new Date("2027-01-21T12:00:00Z");
  await new ReleaseMetadataMaintenance(db, undefined, () => now).sweep();
  expect(
    (
      await db.query(
        "SELECT video_id, video_title, video_published_at, metadata_fetched_at FROM project_releases WHERE project_id=$1",
        [c.id],
      )
    ).rows[0],
  ).toEqual({
    video_id: null,
    video_title: null,
    video_published_at: null,
    metadata_fetched_at: null,
  });
});

it("cannot overwrite an intervening change, undo, delete or newer refresh", async () => {
  database = await createMigratedCloudTestDatabase();
  const db = asCloudDatabase(database);
  let now = new Date("2026-11-01T12:00:00Z");
  const catalog = new SharedProjectCatalog(
    db,
    new MemoryTranscriptObjectStore(),
    () => now,
  );
  const owner = {
    userId: randomUUID(),
    externalSubject: "fixture:maintenance-race",
  };
  await catalog.registerUser(owner, "Owner");
  const video = {
    videoId: "M7lc1UVf-VE",
    title: "Old title",
    publishedAt: "2026-10-01T00:00:00.000Z",
    metadataFetchedAt: now.toISOString(),
  };
  const projects = await Promise.all(
    ["Changed", "Undone", "Deleted", "Refreshed"].map(async (name) => {
      const p = await catalog.createProject(owner, { name });
      await catalog.changeProjectRelease(
        owner,
        p.id,
        {
          command: "mark",
          expectedRevision: 0,
          idempotencyKey: randomUUID(),
          videoId: video.videoId,
        },
        video,
      );
      return p;
    }),
  );
  const [changed, undone, deleted, refreshed] = projects;
  now = new Date("2026-11-26T12:00:00Z");
  const newVideo = {
    ...video,
    videoId: "abcdefghijk",
    title: "New link",
    metadataFetchedAt: now.toISOString(),
  };
  const latest = {
    ...video,
    title: "Newer refresh",
    metadataFetchedAt: now.toISOString(),
  };
  const oldResponse = {
    ...video,
    title: "Late result",
    metadataFetchedAt: now.toISOString(),
  };
  const maintenance = new ReleaseMetadataMaintenance(
    db,
    {
      resolveMany: async () => {
        await catalog.changeProjectRelease(
          owner,
          changed!.id,
          {
            command: "change-video",
            expectedRevision: 1,
            idempotencyKey: randomUUID(),
            videoId: newVideo.videoId,
          },
          newVideo,
        );
        await catalog.changeProjectRelease(owner, undone!.id, {
          command: "undo",
          expectedRevision: 1,
          idempotencyKey: randomUUID(),
        });
        await catalog.changeProjectState(owner, deleted!.id, "delete", {
          expectedVersion: deleted!.version,
          idempotencyKey: randomUUID(),
        });
        await db.query(
          "UPDATE project_releases SET video_title=$2, metadata_fetched_at=$3 WHERE project_id=$1",
          [refreshed!.id, latest.title, latest.metadataFetchedAt],
        );
        return new Map([[video.videoId, oldResponse]]);
      },
    },
    () => now,
  );
  await maintenance.sweep();
  expect(
    (await catalog.getProjectSummary(owner, changed!.id)).release?.video,
  ).toEqual(newVideo);
  expect(
    (await catalog.getProjectSummary(owner, undone!.id)).release,
  ).toBeUndefined();
  expect(
    (
      await db.query("SELECT * FROM project_releases WHERE project_id=$1", [
        deleted!.id,
      ])
    ).rows,
  ).toHaveLength(0);
  expect(
    (await catalog.getProjectSummary(owner, refreshed!.id)).release?.video,
  ).toEqual(latest);
});
